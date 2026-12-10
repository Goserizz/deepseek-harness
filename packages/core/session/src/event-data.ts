/** Immutable event envelopes and the storage readers that serve their payloads. */
import { deepFreeze, snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from './types.ts'

/** Store an immutable projection and return a reader that remains usable after writer teardown. */
export type StoreProjection = (message: Message) => () => Message

/** Read one immutable event payload and optionally store derived messages with the same lifetime. */
export interface SessionEventDataReader<D> {
  (): D
  storeProjection?: StoreProjection
}

interface ProjectionStorageOwner {
  useProjectionStorage(store: StoreProjection): void
}

interface Payload {
  read: SessionEventDataReader<SessionEvent['data']>
  source?: Payload
  owner?: WeakRef<ProjectionStorageOwner>
}

// Only an exact envelope issued by Session may bypass borrowed-seed snapshotting.
const payloads = new WeakMap<SessionEvent, Payload>()

/**
 * Identify an exact immutable envelope issued by Session or an immutable storage reader. Writers
 * may retain these events across awaits. Copies, ordinary frozen objects and exclusively owned
 * mutable restore values still require a synchronous snapshot at the append boundary.
 * @param event - candidate event supplied to the writer.
 * @returns whether the writer may borrow the envelope and its payload.
 */
export function isImmutableSessionEvent(event: SessionEvent): boolean {
  return payloads.has(event)
}

function constant<D>(value: D): () => D {
  return () => value
}

function fromSource(source: Payload): () => SessionEvent['data'] {
  return () => source.read()
}

function copyEnvelope<T extends SessionEvent>(event: T, slot: Payload): T {
  const fields = Object.getOwnPropertyDescriptors(event)
  const copy = Object.freeze(Object.defineProperties({}, {
    ...fields, data: { enumerable: true, get: fromSource(slot) },
  })) as T
  payloads.set(copy, slot)
  return copy
}

/**
 * Freeze an exclusively owned live candidate, retaining its payload until storage acknowledges it.
 * @param event - detached mutable event with JSON fields.
 * @param owner - receiver of an optional projection backing store.
 * @returns the same event with an enumerable data getter.
 */
export function freezeLiveEvent<T extends SessionEvent>(event: T, owner: WeakRef<ProjectionStorageOwner>): T {
  const slot = { read: constant(event.data), owner }
  Object.defineProperty(event, 'data', { enumerable: true, get: fromSource(slot) })
  payloads.set(event, slot)
  return deepFreeze(event)
}

/**
 * Build a frozen envelope over independently backed, deeply frozen event data. The reader must
 * return an equivalent value on every access, including after the handle closes. All enumerable
 * envelope fields are preserved. Nested metadata is detached and frozen.
 * @param event - validated JSON event supplying the envelope metadata. Its data is never read.
 * @param readData - synchronous reader owning the payload's lifetime.
 * @returns a new immutable envelope for the same event.
 */
export function withSessionEventData<T extends SessionEvent>(event: T, readData: SessionEventDataReader<T['data']>): T {
  const fields = Object.getOwnPropertyDescriptors(event)
  const metadata = snapshotJsonValue(Object.defineProperties({}, {
    ...fields, data: { enumerable: true, value: null },
  }))
  if (metadata === undefined) throw new TypeError('event envelope metadata is not losslessly JSON-serializable')
  return copyEnvelope(deepFreeze(metadata) as T, { read: readData })
}

/**
 * Release an accepted event's resident payload after its immutable backing is available. All held
 * event envelopes and snapshots continue to resolve that exact value. Borrowed ordinary objects
 * passed to a storage writer have no Session-owned payload to release.
 * @param event - original accepted event, before any persistence snapshotting.
 * @param readData - equivalent deeply frozen payload, readable for the event's lifetime.
 */
export function releaseSessionEventData<T extends SessionEvent>(event: T, readData: SessionEventDataReader<T['data']>): void {
  const slot = payloads.get(event)
  if (slot === undefined) return
  slot.read = readData
  delete slot.source
  if (readData.storeProjection !== undefined) slot.owner?.deref()?.useProjectionStorage(readData.storeProjection)
}

/**
 * Copy the immutable envelope for a fork, following the source's payload through later writes.
 * @param event - candidate borrowed seed event.
 * @param owner - fork's projection storage owner.
 * @returns an independent envelope, or undefined when the caller must detach borrowed JSON.
 */
export function copyBackedEvent(event: SessionEvent, owner: WeakRef<ProjectionStorageOwner>): SessionEvent | undefined {
  const slot = payloads.get(event)
  if (slot === undefined) return undefined
  const source = slot.source ?? slot
  return copyEnvelope(event, { read: fromSource(source), source, owner })
}

/**
 * Read the backing store supplied by a persistence-owned immutable seed event.
 * @param event - adopted or borrowed seed event.
 * @returns the store for derived messages, if offered by this reader.
 */
export function projectionStorageOf(event: SessionEvent): StoreProjection | undefined {
  const slot = payloads.get(event)
  return (slot?.source ?? slot)?.read.storeProjection
}
