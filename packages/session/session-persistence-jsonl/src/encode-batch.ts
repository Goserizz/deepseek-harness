/** Bounded JSONL encoding of one durable append batch. */
import { Readable } from 'node:stream'
import { isProxy } from 'node:util/types'
import { pipeline } from 'node:stream/promises'
import { constants, createZstdCompress } from 'node:zlib'
import { isImmutableSessionEvent, type SessionEvent } from '@deepseek-ai/dsh-session'
import { materializeAppendBatch } from '@deepseek-ai/dsh-session-persistence'
import { eventLine, eventLines, type JsonlCompression } from './format.ts'
import { compressZstdFrame } from './zstd.ts'

const CHUNK_BYTES = 256 * 1024

/** Capture the identities of a dense batch of immutable Session events before queueing.
 * Other inputs take the existing detached snapshot, including validation of the outer array.
 * @param events - batch supplied to a handle.
 * @returns stable event references or an independently owned JSON snapshot.
 */
export function snapshotAppend(events: readonly SessionEvent[]): readonly SessionEvent[] {
  if (Array.isArray(events) && !isProxy(events) && Object.getPrototypeOf(events) === Array.prototype
    && Reflect.ownKeys(events).length === events.length + 1) {
    const captured: SessionEvent[] = []
    for (let i = 0; i < events.length; i++) {
      const entry = Object.getOwnPropertyDescriptor(events, i)
      if (entry?.enumerable !== true || !Object.hasOwn(entry, 'value')) return materializeAppendBatch(events)
      const event = entry.value as SessionEvent
      if (!isImmutableSessionEvent(event)) return materializeAppendBatch(events)
      captured.push(event)
    }
    return captured
  }
  return materializeAppendBatch(events)
}

function* encodeRows(events: readonly SessionEvent[]): Generator<Buffer> {
  let lines: string[] = []
  let bytes = 0
  for (const event of events) {
    // Borrowed events still pass the writer's lossless JSON and physical codec checks.
    const row = isImmutableSessionEvent(event) ? eventLines(materializeAppendBatch([event])) : eventLine(event)
    const line = row + '\n'
    lines.push(line)
    bytes += Buffer.byteLength(line)
    if (bytes >= CHUNK_BYTES) {
      yield Buffer.from(lines.join(''))
      lines = []
      bytes = 0
    }
  }
  if (lines.length > 0) yield Buffer.from(lines.join(''))
}

/** Write one raw batch or one checksummed Zstandard frame with bounded encoder input.
 * @param events - immutable Session events or call-time detached JSON.
 * @param compression - selected artifact encoding.
 * @param write - consumes the encoded bytes in order before their next use.
 */
export async function writeEventBatch(
  events: readonly SessionEvent[], compression: JsonlCompression, write: (chunk: Buffer) => void | Promise<void>,
): Promise<void> {
  const rows = encodeRows(events)
  const first = rows.next()
  if (first.done) return
  if (compression === 'none') {
    await write(first.value)
    for (const chunk of rows) await write(chunk)
    return
  }
  // Only the final chunk can be smaller than the target.
  if (first.value.length < CHUNK_BYTES) {
    await write(await compressZstdFrame(first.value))
    return
  }
  function* input(): Generator<Buffer> {
    yield first.value as Buffer
    yield* rows
  }
  await pipeline(Readable.from(input(), { objectMode: false }), createZstdCompress({
    chunkSize: CHUNK_BYTES, params: { [constants.ZSTD_c_checksumFlag]: 1 },
  }), async (chunks) => {
    for await (const chunk of chunks) await write(chunk as Buffer)
  })
}
