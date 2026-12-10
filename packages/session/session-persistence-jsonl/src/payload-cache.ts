/** Private immutable backing for event data that outlives a JSONL handle. */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

// One segment can serve many revisions. Unlink before writing any Session bytes so
// process exit also cleans up after a crash. Surviving readers own the descriptor.
const SEGMENT_BYTES = 64 * 1024 * 1024
const DECODED_ROW_BYTE_BUDGET = 4 * 1024 * 1024
/** Small JSON records fit within the per-event memory allowance without a disk index entry. */
export const INLINE_EVENT_BYTES = 512
const closeSegments = new FinalizationRegistry<number>(fd => { closeSync(fd) })

/** Freeze private acyclic JSON, including arrays and keys such as `__proto__`.
 * @param value - detached decoded JSON value.
 * @returns the deeply frozen input.
 */
export function freezeStoredJson<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  const pending: object[] = [value]
  while (pending.length > 0) {
    const current = pending.pop()!
    Object.freeze(current)
    if (Array.isArray(current)) {
      for (const child of current) {
        if (child !== null && typeof child === 'object') pending.push(child)
      }
    } else {
      for (const key of Object.keys(current)) {
        const child = (current as Record<string, unknown>)[key]
        if (child !== null && typeof child === 'object') pending.push(child)
      }
    }
  }
  return value
}

/** Open an anonymous private temporary file. The caller owns the returned descriptor. */
export function openPrivateTemp(): number {
  const path = join(tmpdir(), `dsh-payload-${randomUUID()}`)
  const fd = openSync(path, 'wx+', 0o600)
  try {
    unlinkSync(path)
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

/** Append all bytes at a known unused offset in a private file.
 * @param fd - private writable file descriptor.
 * @param bytes - complete bytes to store.
 * @param start - absolute byte offset.
 */
export function writePrivateBytes(fd: number, bytes: Buffer, start: number): void {
  for (let offset = 0; offset < bytes.length;) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset, start + offset)
    if (count === 0) throw new Error('short write to private Session storage')
    offset += count
  }
}

class Segment {
  readonly fd = openPrivateTemp()
  end = 0

  constructor() {
    closeSegments.register(this, this.fd)
  }

  append(bytes: Buffer): number {
    const start = this.end
    writePrivateBytes(this.fd, bytes, start)
    this.end += bytes.length
    return start
  }

  read(start: number, length: number): Buffer {
    const bytes = Buffer.allocUnsafe(length)
    for (let offset = 0; offset < length;) {
      const count = readSync(this.fd, bytes, offset, length - offset, start + offset)
      if (count === 0) throw new Error('short read from private Session payload cache')
      offset += count
    }
    return bytes
  }
}

type Payload = SessionEvent['data'] | Message
type DataReader<T> = (() => T) & { storeProjection: (message: Message) => () => Message }

/** Content-addressed immutable rows shared by concurrent snapshots and live appends.
 * The index and current write segment hold weak references. All readers share one
 * decoded row, so repeated field reads on that row require no additional I/O.
 */
export class JsonlPayloadCache {
  private current?: WeakRef<Segment>
  private readonly readers = new Map<string, WeakRef<DataReader<Payload>>>()
  private readonly forgotten = new FinalizationRegistry<string>(digest => {
    if (this.readers.get(digest)?.deref() === undefined) this.readers.delete(digest)
  })
  private last?: { segment: Segment; start: number; data: Payload }

  constructor(private readonly reportFailure: (error: unknown) => void) {}

  /** Store immutable bytes for a single JSON record containing `data`.
   * @param row - complete UTF-8 JSON for a current-format physical row or a projected message wrapper.
   * @returns a synchronous reader with the same lifetime as its enclosing event.
   */
  store<T extends Payload>(row: Buffer): DataReader<T> {
    const digest = createHash('sha256').update(row).digest('base64')
    const prior = this.readers.get(digest)?.deref()
    if (prior !== undefined) return prior as DataReader<T>
    let segment = this.current?.deref()
    if (segment === undefined || segment.end + row.length > SEGMENT_BYTES) {
      segment = new Segment()
      this.current = new WeakRef(segment)
    }
    const start = segment.append(row)
    const reader = this.reader(segment, start, row.length)
    this.readers.set(digest, new WeakRef(reader))
    this.forgotten.register(reader, digest)
    return reader as DataReader<T>
  }

  // Capture only the immutable byte location. In particular, the closure must
  // never retain the input Buffer or the original parsed payload.
  private reader(segment: Segment, start: number, length: number): DataReader<Payload> {
    return Object.assign(() => {
      if (this.last?.segment === segment && this.last.start === start) return this.last.data
      const { data } = JSON.parse(segment.read(start, length).toString('utf8')) as { data: Payload }
      freezeStoredJson(data)
      if (length <= DECODED_ROW_BYTE_BUDGET) this.last = { segment, start, data }
      return data
    }, { storeProjection: this.storeProjection })
  }

  private readonly storeProjection = (message: Message): (() => Message) => {
    try {
      return this.store<Message>(Buffer.from(JSON.stringify({ data: message })))
    } catch (error) {
      this.reportFailure(error)
      return () => message
    }
  }
}
