/** Bounded current-generation frame input and plaintext scanning. */
import { createHash } from 'node:crypto'
import { closeSync, readSync } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { scheduler } from 'node:timers/promises'
import { constants, createZstdDecompress, zstdDecompressSync } from 'node:zlib'
import type { SessionEvent, SessionHeader, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { SessionFormatError } from '@deepseek-ai/dsh-session-format'
import { SessionLogScanner } from './format.ts'
import { openPrivateTemp, writePrivateBytes, type JsonlPayloadCache } from './payload-cache.ts'
import { scanZstdFrames } from './zstd.ts'

const CHUNK = 128 * 1024
const DECODE_YIELD_INTERVAL_MS = 500

/** The prefix visible at open. Small structural and compressed reads share a bounded window. */
export class ZstdFilePrefix {
  private page: Buffer = Buffer.alloc(0)
  private pageStart = 0

  constructor(private readonly fd: number, readonly length: number) {}

  /**
   * Read compressed bytes through the current window.
   * @param start - inclusive byte offset in the prefix.
   * @param end - exclusive byte offset in the prefix.
   * @returns a view that stays valid across subsequent reads.
   */
  subarray(start: number, end: number): Buffer {
    if (start < this.pageStart || end > this.pageStart + this.page.length) {
      const length = Math.min(this.length - start, Math.max(CHUNK, end - start))
      const page = Buffer.allocUnsafe(length)
      for (let offset = 0; offset < length;) {
        const count = readSync(this.fd, page, offset, length - offset, start + offset)
        if (count === 0) throw new SessionFormatError('Zstandard Session file shrank during read')
        offset += count
      }
      this.page = page
      this.pageStart = start
    }
    return this.page.subarray(start - this.pageStart, end - this.pageStart)
  }

  /**
   * Decode an unsigned little-endian field for the frame scanner.
   * @param start - byte offset of the field.
   * @param length - number of bytes to decode.
   * @returns the value of the field.
   */
  readUIntLE(start: number, length: number): number {
    return this.subarray(start, start + length).readUIntLE(0, length)
  }
}

/** Capture the originally observed byte prefix after an overlapping mutation. A second read
 * verifies that the copied bytes still agree with the held source, including after rollback.
 * @param source - bounded prefix of the open file.
 * @param fd - descriptor for an independent second pass over that prefix.
 * @param signal - optional cancellation between chunks.
 * @returns an anonymous descriptor owned by the caller.
 */
export async function snapshotZstdPrefix(source: ZstdFilePrefix, fd: number, signal?: AbortSignal): Promise<number> {
  const copy = openPrivateTemp()
  try {
    const captured = createHash('sha256')
    const observed = createHash('sha256')
    for (const [input, hash] of [[source, captured], [new ZstdFilePrefix(fd, source.length), observed]] as const) {
      for (let pos = 0; pos < source.length; pos += CHUNK) {
        signal?.throwIfAborted()
        const bytes = input.subarray(pos, Math.min(source.length, pos + CHUNK))
        hash.update(bytes)
        if (input === source) writePrivateBytes(copy, bytes, pos)
        if (pos % (4 * 1024 * 1024) === 0) await scheduler.yield()
      }
    }
    if (!captured.digest().equals(observed.digest())) throw new SessionFormatError('Zstandard Session prefix changed during retry')
    return copy
  } catch (error) {
    closeSync(copy)
    throw error
  }
}

type Source = Pick<ZstdFilePrefix, 'length' | 'subarray' | 'readUIntLE'>
class FrameDecodeError extends SessionFormatError {}

async function consumeFrame(
  source: Source, start: number, end: number, torn: boolean,
  consume: (bytes: Buffer) => void, signal?: AbortSignal,
): Promise<void> {
  const options = torn ? { finishFlush: constants.ZSTD_e_flush } : {}
  const failure = (cause: unknown) => new FrameDecodeError(
    `corrupt Zstandard session log: frame at byte ${start} failed validation`, { cause },
  )
  if (end - start <= CHUNK) {
    const input = source.subarray(start, end)
    let decoded: Buffer | undefined
    try {
      decoded = zstdDecompressSync(input, { ...options, maxOutputLength: CHUNK })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE') throw failure(error)
    }
    if (decoded !== undefined) {
      consume(decoded)
      return
    }
  }
  function* compressed(): Generator<Buffer> {
    for (let pos = start; pos < end; pos += CHUNK) yield source.subarray(pos, Math.min(end, pos + CHUNK))
  }
  const inflate = createZstdDecompress({ ...options, chunkSize: CHUNK })
  let rowFailure: { error: unknown } | undefined
  try {
    await pipeline(Readable.from(compressed(), { objectMode: false }), inflate, async (chunks) => {
      for await (const bytes of chunks) {
        if (rowFailure !== undefined) continue
        try {
          consume(bytes as Buffer)
        } catch (error) {
          // The frame checksum takes precedence over interpretations of damaged bytes.
          rowFailure = { error }
        }
      }
    }, { signal })
  } catch (error) {
    signal?.throwIfAborted()
    if ((error as NodeJS.ErrnoException).code?.startsWith('ZSTD_') === true) throw failure(error)
    throw error
  }
  if (rowFailure !== undefined) throw rowFailure.error
}

/** Read and validate complete frames, recovering complete records from a decodable torn suffix.
 * @param source - immutable compressed bytes or an opened file prefix checked for concurrent changes by its caller.
 * @param payloads - private immutable row storage shared by this backend's readers.
 * @param signal - optional cancellation during file decoding.
 * @returns logical history plus the first-write repair coordinates.
 */
export async function readZstdSession(source: Source, payloads: JsonlPayloadCache, signal?: AbortSignal): Promise<{
  meta: SessionHeader
  inheritedEventCount: SessionLogOffset
  events: SessionEvent[]
  tornTruncateTo: number | undefined
  recoveredTail: SessionEvent[]
}> {
  signal?.throwIfAborted()
  const { frames, tornStart } = scanZstdFrames(source)
  const header = frames[0]
  if (header === undefined) throw new SessionFormatError('empty or header-less Zstandard session log')
  const parts: Buffer[] = []
  await consumeFrame(source, header.start, header.end, false, (bytes) => {
    if (bytes.length === 0) return
    const newline = bytes.indexOf(10)
    if (parts.at(-1)?.at(-1) === 10 || newline !== -1 && newline !== bytes.length - 1) {
      throw new SessionFormatError('corrupt Zstandard session log: first frame is not exactly one header line')
    }
    parts.push(bytes)
  }, signal)
  if (parts.at(-1)?.at(-1) !== 10) {
    throw new SessionFormatError('corrupt Zstandard session log: first frame is not exactly one header line')
  }
  const scanner = new SessionLogScanner(Buffer.concat(parts), 'recoverable', payloads)
  const consume = (bytes: Buffer) => { scanner.write(bytes) }
  let deadline = performance.now() + DECODE_YIELD_INTERVAL_MS
  for (const frame of frames) {
    if (frame === header) continue
    signal?.throwIfAborted()
    await consumeFrame(source, frame.start, frame.end, false, consume, signal)
    if (performance.now() >= deadline) {
      await scheduler.yield()
      deadline = performance.now() + DECODE_YIELD_INTERVAL_MS
    }
  }
  signal?.throwIfAborted()
  const complete = scanner.checkpoint()
  if (complete.committedBytes !== complete.inputBytes) {
    throw new SessionFormatError('corrupt Zstandard session log: complete frame contains a torn JSONL record')
  }
  if (tornStart !== undefined) {
    // A torn frame can fail *after* yielding a prefix. Validate decompression
    // to EOF before letting any of its records alter the committed scanner.
    let decodable = true
    try {
      await consumeFrame(source, tornStart, source.length, true, () => {}, signal)
    } catch (error) {
      if (!(error instanceof FrameDecodeError)) throw error
      decodable = false
    }
    if (decodable) await consumeFrame(source, tornStart, source.length, true, consume, signal)
  }
  signal?.throwIfAborted()
  const { meta, inheritedEventCount, events } = scanner.finish()
  return { meta, inheritedEventCount, events, tornTruncateTo: tornStart, recoveredTail: events.slice(complete.eventCount) }
}
