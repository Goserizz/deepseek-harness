import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message, UserMessage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import {
  adoptSessionEvent, buildForkSeed, deriveEventMessage, freezeInlineSessionEvent, interruptedTurnClosers,
  isImmutableSessionEvent, releaseSessionEventData, SessionId, SessionLogOffset, SessionSeq, withSessionEventData,
} from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionMessageProjection } from '@deepseek-ai/dsh-session'
import { memoryContext } from './context.ts'
import { fixtureRestored, fixtureSession } from './fixtures.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'test/page-projection': { seq: SessionSeq; text: string }
  }
}

const projection: SessionMessageProjection<'test/page-projection'> = {
  type: 'test/page-projection',
  project(event, context) {
    const { seq, text } = event.data
    const source = deriveEventMessage(context.events[seq]!, context.messages)!
    return new Map([[seq, deepFreeze({ ...source, content: [{ type: 'text' as const, text }] })]])
  },
}

function user(text: string): UserMessage {
  return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
}

describe('immutable event backing', () => {
  it('lets writers borrow only exact immutable envelopes and snapshots their fork metadata', async () => {
    const ctx = await memoryContext()
    const parent = await fixtureSession(ctx, SessionId('identity-parent'))
    const live = parent.append('user/message', user('hello'), { surfaceOp: 'append' })
    const copy = Object.freeze(Object.defineProperties({}, Object.getOwnPropertyDescriptors(live))) as typeof live
    const shallow = Object.freeze({ ...live, data: user('borrowed') })
    expect(isImmutableSessionEvent(live)).toBe(true)
    expect(isImmutableSessionEvent(copy)).toBe(false)
    expect(isImmutableSessionEvent(shallow)).toBe(false)
    const sources = [SessionSeq(0)]
    const backed = withSessionEventData({ ...live, seq: SessionSeq(1), get sourceEventSeqs() { return sources } }, () => live.data)
    sources.push(SessionSeq(1))
    expect(isImmutableSessionEvent(backed)).toBe(true)
    expect(backed.sourceEventSeqs).toEqual([0])
    expect(Object.isFrozen(backed.sourceEventSeqs)).toBe(true)
    const seed = buildForkSeed([shallow, backed], SessionSeq(1))
    const id = SessionId('identity-child')
    const child = await fixtureSession(ctx, id, seed, { ...parent.header, id, isSeeded: true }, SessionLogOffset(2))
    expect(child.snapshotEvents().every(isImmutableSessionEvent)).toBe(true)
  })

  it('shares immutable inline payloads across distinct fork envelopes', async () => {
    const ctx = await memoryContext()
    const row = freezeInlineSessionEvent({
      type: 'user/message', seq: SessionSeq(0), time: 5, surfaceOp: 'append', data: user('inline'),
    } satisfies SessionEvent<'user/message'>)
    const fork = await fixtureSession(ctx, SessionId('inline'), [row])
    const child = (await fork.readEvents())[0]!
    expect(child).not.toBe(row)
    expect(isImmutableSessionEvent(child)).toBe(true)
    expect(isImmutableSessionEvent(Object.create(row) as SessionEvent)).toBe(false)
    expect(Object.isFrozen(child.data)).toBe(true)
    expect(Object.getOwnPropertyDescriptor(child, 'data')).toHaveProperty('value', row.data)
    const read = vi.fn(() => row.data)
    releaseSessionEventData(child, read)
    expect(child.data).toBe(row.data)
    expect(read).not.toHaveBeenCalled()
  })

  it('preserves accepted event identity, held snapshots and fields across partial batch acknowledgement', async () => {
    const ctx = await memoryContext()
    const session = await fixtureSession(ctx, SessionId('partial'))
    const events = session.append([
      ['user/message', user('first'), { surfaceOp: 'append' }],
      ['user/message', user('second'), { surfaceOp: 'append', sourceEventSeqs: [SessionSeq(0)] }],
    ])
    const held = session.snapshotEvents()
    const expected = structuredClone(held)
    const remaining = held[1]!.data
    const read = vi.fn(() => deepFreeze(structuredClone(expected[0]!.data)))
    releaseSessionEventData(events[0]!, read)
    expect(session.snapshotEvents()).toBe(held)
    expect(session.eventAt(SessionSeq(0))).toBe(events[0])
    expect(read).not.toHaveBeenCalled()
    expect(structuredClone(held)).toEqual(expected)
    expect(read).toHaveBeenCalledTimes(1)
    expect(held[1]!.data).toBe(remaining)
    const messages = session.deriveMessages()
    expect(messages).toEqual(expected.map(event => event.data))
    expect(session.deriveEventMessage(events[0]!)).toBe(messages[0])
    expect(Object.isFrozen(held[0]!.data)).toBe(true)
  })

  it('keeps fork and restore readers independent, including unknown ignorable fields', async () => {
    const ctx = await memoryContext()
    const message = deepFreeze(user('original'))
    const read = vi.fn(() => message)
    const source = withSessionEventData({
      type: 'user/message', seq: SessionSeq(0), time: 17, surfaceOp: 'append',
      get data(): UserMessage { throw new Error('eager payload read') },
    } satisfies SessionEvent<'user/message'>, read)
    expect(read).not.toHaveBeenCalled()
    const opaque = { type: 'plugin:test/record', seq: SessionSeq(1), time: 20, ignorable: true,
      sourceEventSeqs: [0], data: { value: [false, null, {}] },
    } as object as SessionEvent
    const record = withSessionEventData(opaque, () => deepFreeze(opaque.data))
    const seed = [source, record]
    const id = SessionId('cold')
    const base = await fixtureSession(ctx, id)
    const restored = fixtureRestored(ctx, id, seed, base.header, SessionLogOffset(0), 'shared-frozen')
    const childId = SessionId('fork')
    const fork = await fixtureSession(ctx, childId, buildForkSeed(seed, record.seq), {
      ...base.header, id: childId, isSeeded: true,
    }, SessionLogOffset(2))
    expect(fork.eventAt(SessionSeq(0))).not.toBe(source)
    expect(fork.inheritedEventCount).toBe(2)
    const childSnapshot = fork.snapshotEvents()
    read.mockClear()
    expect(childSnapshot[0]!.data).toEqual(message)
    expect(read).toHaveBeenCalledTimes(1)
    expect(childSnapshot[1]).toEqual(opaque)
    expect(Object.isFrozen(childSnapshot[1]!.sourceEventSeqs)).toBe(true)
    const childRead = vi.fn(() => deepFreeze(structuredClone(message)))
    releaseSessionEventData(childSnapshot[0]!, childRead)
    expect(fork.deriveMessages()).toEqual([message])
    expect(childRead).toHaveBeenCalledTimes(1)
    expect(restored.eventAt(SessionSeq(0))).toBe(source)
    expect(restored.deriveMessages()).toEqual([message])
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('follows a late parent acknowledgement until a fork acquires its own backing', async () => {
    const ctx = await memoryContext()
    const parent = await fixtureSession(ctx, SessionId('pending-parent'))
    const live = parent.append('user/message', user('before fork'), { surfaceOp: 'append' })
    const original = live.data
    const child = await fixtureSession(ctx, SessionId('pending-child'), [live])
    const inherited = (await child.readEvents())[0]!
    expect(inherited).not.toBe(live)
    const readParent = vi.fn(() => original)
    const readChild = vi.fn(() => original)
    releaseSessionEventData(live, readParent)
    expect(inherited.data).toBe(original)
    expect(readParent).toHaveBeenCalledOnce()
    releaseSessionEventData(inherited, readChild)
    expect(inherited.data).toBe(original)
    expect(readChild).toHaveBeenCalledOnce()
    expect(readParent).toHaveBeenCalledOnce()
    expect(live.data).toBe(original)
    expect(readParent).toHaveBeenCalledTimes(2)
  })

  it('uses seed storage for projected messages during replay and atomic batches', async () => {
    const ctx = await memoryContext()
    const original = deepFreeze(user('seed'))
    const storeProjection = vi.fn((message: Message) => () => deepFreeze(structuredClone(message)))
    const seed = withSessionEventData({
      type: 'user/message', seq: SessionSeq(0), time: 2, data: original, surfaceOp: 'append',
    } satisfies SessionEvent<'user/message'>, Object.assign(() => original, { storeProjection }))
    const decision: SessionEvent<'test/page-projection'> = {
      type: 'test/page-projection', seq: SessionSeq(1), time: 3, data: { seq: seed.seq, text: 'restored' },
    }
    const session = await fixtureSession(ctx, SessionId('projected-seed'), [seed, decision], undefined, undefined, [projection])
    const first = session.deriveMessages()[0]!
    expect(first.content).toEqual([{ type: 'text', text: 'restored' }])
    expect(storeProjection).toHaveBeenCalledOnce()
    session.append([
      ['test/page-projection', { seq: seed.seq, text: 'next' }],
      ['test/page-projection', { seq: seed.seq, text: 'final' }],
    ])
    expect(storeProjection).toHaveBeenCalledTimes(3)
    expect(session.deriveMessages()[0]!.content).toEqual([{ type: 'text', text: 'final' }])
    expect(first.content).toEqual([{ type: 'text', text: 'restored' }])
    expect(seed.data).toBe(original)
  })

  it('retains previous and current plugin projections through a late backing handoff', async () => {
    const ctx = await memoryContext()
    const session = await fixtureSession(ctx, SessionId('late'), undefined, undefined, undefined, [projection])
    const source = session.append('user/message', user('original'), { surfaceOp: 'append' })
    const original = source.data
    session.append('test/page-projection', { seq: source.seq, text: 'first' })
    const stored: Message[] = []
    const loads = vi.fn((index: number) => deepFreeze(structuredClone(stored[index]!)))
    const read = Object.assign(() => original, { storeProjection(message: Message) {
      const index = stored.push(structuredClone(message)) - 1
      return () => loads(index)
    } })
    releaseSessionEventData(source, read)
    expect(stored).toHaveLength(1)
    const first = session.deriveMessages()[0]!
    session.append('test/page-projection', { seq: source.seq, text: 'second' })
    expect(stored).toHaveLength(2)
    const current = session.deriveMessages()[0]!
    expect(current).toBe(session.deriveEventMessage(source))
    expect(current.content).toEqual([{ type: 'text', text: 'second' }])
    expect(first.content).toEqual([{ type: 'text', text: 'first' }])
    expect(loads).toHaveBeenCalledWith(1)
    expect(Object.isFrozen(current.content)).toBe(true)
    expect(source.data).toBe(original)
  })

  it('retries a failed payload read without duplicating previously projected nodes', async () => {
    const ctx = await memoryContext()
    const session = await fixtureSession(ctx, SessionId('retry'))
    const first = session.append('user/message', user('one'), { surfaceOp: 'append' })
    const second = session.append('user/message', user('two'), { surfaceOp: 'append' })
    const data = second.data
    releaseSessionEventData(second, vi.fn(() => data).mockImplementationOnce(() => { throw new Error('unavailable') }))
    expect(() => session.deriveMessages()).toThrow('unavailable')
    expect(session.deriveMessages()).toEqual([first.data, data])
  })

  it('decodes a backed assistant settlement once per restore validation and model derivation', async () => {
    const ctx = await memoryContext()
    const base = await fixtureSession(ctx, SessionId('assistant'))
    const event = base.append('assistant/message', { turn: 1, step: 1, stream: [], message: {
      id: user('id').id, role: 'assistant', source: { kind: 'model', provider: 'test', model: 'test' },
      content: [{ type: 'text', text: 'visible' }],
    } }, { surfaceOp: 'append' })
    const read = vi.fn(() => deepFreeze(structuredClone(event.data)))
    const backed = withSessionEventData(event, read)
    expect(adoptSessionEvent(backed)).toBe(backed)
    expect(read).toHaveBeenCalledTimes(1)
    read.mockClear()
    const restored = fixtureRestored(ctx, base.id, [backed], base.header, SessionLogOffset(0), 'shared-frozen')
    expect(read).toHaveBeenCalledTimes(1)
    const messages = restored.deriveMessages()
    expect(messages).toEqual([event.data.message])
    expect(read).toHaveBeenCalledTimes(2)
    expect(restored.deriveEventMessage(backed)).toBe(messages[0])
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('repairs only the open tail without reading completed assistant or tool results', () => {
    const closed = withSessionEventData({
      seq: SessionSeq(0), time: 1, type: 'tool/result', surfaceOp: 'append',
    } as SessionEvent<'tool/result'>, () => { throw new Error('read closed turn') })
    const events: SessionEvent[] = [closed, { seq: SessionSeq(1), time: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]
    expect(interruptedTurnClosers(events)).toEqual([])
    events.push({ seq: SessionSeq(2), time: 2, type: 'turn/start', data: { turn: 2 } })
    expect(interruptedTurnClosers(events)).toEqual([{ seq: 3, time: 2, type: 'turn/end', data: { turn: 2, reason: { kind: 'interrupted' } } }])
  })
})
