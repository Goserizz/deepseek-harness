/** Package-local cold-open diagnostic. Run in a fresh Node process with --expose-gc. */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { zstdCompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import {
  buildForkSeed, buildSessionHeader, checkSessionLog, SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq,
} from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'

const root = await mkdtemp(join(tmpdir(), 'dsh-cold-open-'))
const id = SessionId('cold-memory')
const dir = join(root, '_no-cwd', id)
const ctx = new Context()
const large = process.argv.includes('--large')
const rows = large ? 2048 : 32_768
const sizes = large ? [64 * 1024, 128 * 1024] : [40, 80, 80, 160, 256, 380, 640, 1024, 2048, 8192]
const batchRows = large ? 8 : 128
let bytes = 0

async function memory() {
  assert(global.gc, 'use --expose-gc')
  await setImmediate()
  global.gc()
  return process.memoryUsage().heapUsed
}

try {
  await mkdir(dir, { recursive: true })
  const file = await open(join(dir, `session.v${SESSION_FORMAT_VERSION}.jsonl.zstd`), 'wx', 0o600)
  try {
    const header = { type: 'session', version: SESSION_FORMAT_VERSION, id, createdAt: 0, isSeeded: false, delegationDepth: 0 }
    await file.writeFile(zstdCompressSync(JSON.stringify(header) + '\n'))
    let batch = ''
    for (let seq = 0; seq < rows; seq++) {
      const text = `row-${seq}/` + 'x'.repeat(sizes[seq % sizes.length]!)
      const row = JSON.stringify({ seq, time: seq, type: 'extension/opaque', ignorable: true, data: { text } }) + '\n'
      batch += row
      bytes += Buffer.byteLength(row)
      if (seq % batchRows === batchRows - 1) {
        await file.writeFile(zstdCompressSync(batch))
        batch = ''
      }
    }
  } finally {
    await file.close()
  }
  await ctx.plugin(Jsonl, { root })
  const baseline = await memory()
  const start = performance.now()
  const handle = await ctx.sessionPersistence.open(id, 'read')
  try {
    const { events } = await handle.read()
    const ms = Math.round(performance.now() - start)
    assert.equal(events.length, rows)
    assert.equal(events.at(-1)?.seq, rows - 1)
    const retainedHeapBytes = await memory() - baseline
    assert.match((events[100]!.data as { text: string }).text, /^row-100\//)
    console.log(JSON.stringify({ rows, bytes, ms, retainedHeapBytes, maxRssKiB: process.resourceUsage().maxRSS, node: process.version }))
    if (process.argv.includes('--fork')) {
      const forkStart = performance.now()
      const childId = SessionId('fork-memory')
      const child = checkSessionLog(childId, buildSessionHeader(childId, { isSeeded: true }),
        buildForkSeed(events, SessionSeq(rows - 1)), SessionLogOffset(rows), 'snapshot')
      const writer = await ctx.sessionPersistence.create(child.header, {
        inheritedEventCount: child.inheritedEventCount,
        parentSource: { sessionId: id, endSeq: child.inheritedEventCount, continuation: child.events.slice(child.inheritedEventCount) },
      })
      await writer.close()
      const opened = await ctx.sessionPersistence.open(childId, 'read')
      try {
        assert.equal(opened.inheritedEventCount, rows)
        const result = await opened.read()
        assert.equal(result.events.length, rows + 1)
        assert.equal(result.events.at(-1)?.type, 'session/end-seed')
        assert.match((result.events[100]!.data as { text: string }).text, /^row-100\//)
        console.log(JSON.stringify({ forkRows: result.events.length, forkMs: Math.round(performance.now() - forkStart),
          retainedHeapBytes: await memory() - baseline, maxRssKiB: process.resourceUsage().maxRSS }))
      } finally {
        await opened.close()
      }
    }
  } finally {
    await handle.close()
  }
} finally {
  await ctx.fiber.dispose()
  await rm(root, { recursive: true, force: true })
}
