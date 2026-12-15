/** Immutable Session event envelopes and the readers that supply their data. */
import { deepFreeze, snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from './types.ts'

/** Store a projected message and return an immutable reader that survives writer teardown. */
export type StoreProjection = (message: Message) => () => Message

/** Read one deeply frozen payload synchronously, optionally offering storage for derived messages. */
export interface SessionEventDataReader<D> {
  (): D
  storeProjection?: StoreProjection
}

/** The Session surface can use the same storage for messages derived from its events. */
export interface ProjectionStorageOwner {
  /** @param store - storage for immutable message projections. */
  useProjectionStorage(store: StoreProjection): void
}

interface Payload {
  read: SessionEventDataReader<SessionEvent['data']>
  source?: Payload | undefined
  owner?: WeakRef<ProjectionStorageOwner>
}

// Returning the plain envelope from super() installs the derived class's private field
// on that exact object. JSON keys and prototypes stay unchanged. Even a descriptor
// copy cannot inherit the writer's permission to borrow or release an envelope.
// oxlint-disable-next-line typescript/no-extraneous-class -- the derived private field requires a base constructor.
class Envelope {
  constructor(event: SessionEvent) { return event }
}

class EventData extends Envelope {
  readonly #payload: Payload | null

  constructor(event: SessionEvent, payload: Payload | null) {
    super(event)
    this.#payload = payload
  }

  static read(this: EventData): SessionEvent['data'] {
    // oxlint-disable-next-line typescript/no-non-null-assertion -- only backed envelopes install this getter.
    return this.#payload!.read()
  }

  static of(event: unknown): Payload | null | undefined {
    if (typeof event === 'object' && event !== null && #payload in event) return event.#payload
    return undefined
  }
}

/**
 * Check whether the original event has an immutable storage reader or inline payload.
 * @param event - candidate supplied to a writer.
 * @returns whether the writer may borrow the exact envelope and its immutable payload across awaits.
 */
export function isImmutableSessionEvent(event: SessionEvent): boolean {
  return EventData.of(event) !== undefined
}

function constant<D>(value: D): () => D {
  return () => value
}

function readSource(this: Payload): SessionEvent['data'] {
  // oxlint-disable-next-line typescript/no-non-null-assertion -- the child only uses this reader while following its parent.
  return this.source!.read()
}

// Installing one shared accessor on a fresh envelope keeps the objects in V8's fast property mode.
// Replacing an existing data property with a getter allocates a dictionary per event.
function copyEnvelope<T extends SessionEvent>(event: T, payload: Payload): T {
  const copy = Object.defineProperties({}, {
    ...Object.getOwnPropertyDescriptors(event),
    // oxlint-disable-next-line typescript/unbound-method -- the accessor receiver must be the exact envelope.
    data: { enumerable: true, get: EventData.read },
  }) as T
  Object.freeze(new EventData(copy, payload))
  return copy
}

/**
 * Freeze a small storage row that will always keep its data inline. A fork can share its frozen
 * payload without a reader. Calling `releaseSessionEventData` on an inline row has no effect.
 * @param event - exclusively owned decoded JSON with ordinary data properties.
 * @returns the same deeply frozen envelope.
 */
export function freezeInlineSessionEvent<T extends SessionEvent>(event: T): T {
  deepFreeze(new EventData(event, null))
  return event
}

/**
 * Freeze detached JSON fields and keep the payload resident until storage acknowledges it.
 * @param event - exclusively owned mutable envelope and detached data.
 * @param owner - live surface to notify when storage becomes available. Omit for a seed or storage row.
 * @returns a new immutable envelope over the frozen fields with an enumerable data getter.
 */
export function freezeSessionEvent<T extends SessionEvent>(event: T, owner?: WeakRef<ProjectionStorageOwner>): T {
  const payload: Payload = { read: constant(event.data) }
  if (owner !== undefined) payload.owner = owner
  return copyEnvelope(deepFreeze(event), payload)
}

/**
 * Build an immutable envelope without reading the original payload. The reader must return equivalent
 * deeply frozen JSON on every access, including after its handle closes. Read failures reach the caller.
 * @param event - validated JSON event supplying the envelope metadata, detached and frozen here.
 * @param readData - synchronous reader owning the payload's lifetime.
 * @returns a new immutable envelope for the same event.
 * @throws when the envelope metadata cannot be copied losslessly.
 */
export function withSessionEventData<T extends SessionEvent>(event: T, readData: SessionEventDataReader<T['data']>): T {
  const metadata = snapshotJsonValue(Object.defineProperties({}, {
    ...Object.getOwnPropertyDescriptors(event), data: { enumerable: true, value: null },
  }))
  if (metadata === undefined) {
    throw /* plain-error: The validated envelope must have JSON metadata. */ new TypeError('event envelope metadata is not losslessly JSON-serializable')
  }
  // Freeze the detached metadata before installing the getter so this operation never loads the data.
  return copyEnvelope(deepFreeze(metadata) as T, { read: readData })
}

/**
 * Release a resident payload only once independent immutable storage is available. Retained snapshots
 * keep the same envelope. Inline events and ordinary borrowed objects are unaffected.
 * @param event - original accepted event, before any writer snapshotting.
 * @param readData - equivalent deeply frozen payload, readable for the event's lifetime.
 */
export function releaseSessionEventData<T extends SessionEvent>(event: T, readData: SessionEventDataReader<T['data']>): void {
  const payload = EventData.of(event)
  if (payload == null) return
  payload.read = readData
  if (payload.source !== undefined) payload.source = undefined
  if (readData.storeProjection !== undefined) payload.owner?.deref()?.useProjectionStorage(readData.storeProjection)
}

/**
 * Copy a trusted event for a fork, sharing its immutable payload.
 * @param event - immutable seed object or ordinary borrowed JSON.
 * @returns an independent fork envelope following its source's payload, or undefined for ordinary JSON.
 */
export function copyBackedEvent(event: SessionEvent): SessionEvent | undefined {
  const payload = EventData.of(event)
  if (payload === undefined) return undefined
  if (payload === null) {
    const copy = { ...event }
    Object.freeze(new EventData(copy, null))
    return copy
  }
  const source = payload.source ?? payload
  // Never copy source.read into the child. Its resident payload can be released after the fork.
  return copyEnvelope(event, { read: readSource, source })
}

/**
 * Offer a seed's projection storage to its Session, or notify it when the writer acknowledges the seed.
 * @param event - adopted or copied seed event.
 * @param owner - Session surface, held weakly so a retained event does not keep the log alive.
 */
export function bindSessionEventStorage(event: SessionEvent, owner: WeakRef<ProjectionStorageOwner>): void {
  const payload = EventData.of(event)
  if (payload == null) return
  const store = (payload.source ?? payload).read.storeProjection
  if (store !== undefined) owner.deref()?.useProjectionStorage(store)
  else payload.owner ??= owner
}
