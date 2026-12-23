/**
 * The `sessionStats` projection unit: a pure fold of step boundaries, stream
 * embedded streams, tool pairs, and assembled assistant messages into whole-log counts
 * and wall times.
 *
 * `step/end` — not `assistant/message` — is the counted step event because it
 * is the step lifecycle authority: the loop appends exactly one per entered
 * step, in a `finally`, so completed, failed, cancelled, and max-tokens steps
 * all land one. Counting assembled assistant messages instead would overcount
 * max-tokens usage-host messages (empty content, excluded from the surface)
 * and undercount cancelled steps (aborted before the message assembles).
 *
 * The wall-time folds mirror the client window fold field by field
 * (`deriveStats` in dsh-client-ui-conversation, that fold's whole-window
 * fallback role): model time is `step/start` → `assistant/message`, first
 * token is the first non-empty delta chunk and survives an in-step
 * `llm/retry`, decode spans first token → assembled message on steps that
 * also report output tokens, and tool time pairs `tool/call` → `tool/result`
 * by callId. A cancelled step assembles no message, so its partial stream
 * time stays uncounted in every time figure — matching the window, which
 * renders it as an untimed interrupted node.
 *
 * @module @deepseek-ai/dsh-session-stats/projection
 */

import { z } from 'zod'
import { assistantStreamFirstTokenTime } from '@deepseek-ai/dsh-llm'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'


/** Accumulated whole-log figures (the view is exactly these totals). */
interface SessionStatsTotals {
  /** Distinct turns with at least one closed step so far. */
  turns: number
  /** Closed steps so far. */
  steps: number
  /** Summed model wall time over message-assembling steps, ms. */
  llmMs: number
  /** Summed matched tool call→result wall time, ms. */
  toolMs: number
  /** Summed first-token latency over `ttftSteps`, ms. */
  ttftMs: number
  /** Steps carrying a recorded first token. */
  ttftSteps: number
  /** Summed decode wall time over usage-reporting steps, ms. */
  decodeMs: number
  /** Summed provider output tokens over the same steps. */
  decodeTokens: number
}

/**
 * Fold state: the totals plus the in-flight boundaries they accrue from.
 * Turn numbers are host-assigned and monotonic per session, so a single
 * `lastTurn` slot decides "first closed step of a new turn"; the state is
 * plain JSON per the unit contract (persisted-cache precondition).
 */
interface SessionStatsState extends SessionStatsTotals {
  /** Last ten counted turns plus at most one current turn still awaiting its first `step/end`. */
  recentTurns: RecentTurnStats[]
  /** Turn of the last counted `step/end`; null before the first. */
  lastTurn: number | null
  /** The open step's boundary facts; null outside a step or after its message assembled. */
  openStep: { turn: number; step: number; startTime: number; firstTokenTime: number | null } | null
  /** Dispatch times and owning turns of tool calls whose result has not landed, by callId. */
  pendingCalls: Record<string, { startTime: number; turn: number }>
}

/** One turn's bounded contribution; `turns` is 1 once that turn first closes a step. */
interface RecentTurnStats extends SessionStatsTotals {
  turn: number
}

const statsWindowSchema = z.object({
  turns: z.number().int().nonnegative(),
  steps: z.number().int().nonnegative(),
  llmMs: z.number().nonnegative(),
  toolMs: z.number().nonnegative(),
  ttftMs: z.number().nonnegative(),
  ttftSteps: z.number().int().nonnegative(),
  decodeMs: z.number().nonnegative(),
  decodeTokens: z.number().nonnegative(),
}).strict()

const recentTurnSchema = statsWindowSchema.extend({
  turn: z.number().int().nonnegative(),
}).strict()

const sessionStatsSchema = statsWindowSchema.extend({
  recent10Turns: statsWindowSchema,
}).strict()

/**
 * The fold state's shape (totals plus in-flight boundaries), validated on
 * persisted-cache rows after their `ver` gate — the unit's input boundary.
 * The view is a strict subset of the state, so this schema extends
 * the window shape with the boundary fields.
 */
const sessionStatsStateSchema = statsWindowSchema.extend({
  lastTurn: z.number().int().nonnegative().nullable(),
  openStep: z.object({
    turn: z.number().int().nonnegative(),
    step: z.number().int().nonnegative(),
    startTime: z.number().nonnegative(),
    firstTokenTime: z.number().nonnegative().nullable(),
  }).nullable(),
  pendingCalls: z.record(z.string(), z.object({ startTime: z.number().nonnegative(), turn: z.number().int().nonnegative() }).strict()),
  recentTurns: z.array(recentTurnSchema).max(11),
})

const WINDOW_ZERO: SessionStatsTotals = {
  turns: 0, steps: 0, llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0,
}

/** Fold one delta into a turn's bucket; a counted turn marks its first closed step. */
function updateRecentTurn(turns: readonly RecentTurnStats[], turn: number, delta: Partial<SessionStatsTotals>, counted = false): RecentTurnStats[] {
  const index = turns.findIndex(entry => entry.turn === turn)
  const base: RecentTurnStats = index === -1 ? { turn, ...WINDOW_ZERO } : { ...turns[index]! }
  if (counted) base.turns = 1
  for (const key of Object.keys(WINDOW_ZERO) as (keyof SessionStatsTotals)[]) {
    if (key !== 'turns' && delta[key] !== undefined) base[key] += delta[key]
  }
  const next = [...turns]
  if (index === -1) next.push(base)
  else next[index] = base
  // A wire window holds only counted turns. Keep room for one not-yet-counted
  // current turn, and evict the oldest counted turn once an eleventh arrives.
  while (next.length > 11 || next.filter(entry => entry.turns > 0).length > 10) {
    const overCounted = next.filter(entry => entry.turns > 0).length > 10
    const at = next.findIndex(entry => !overCounted || entry.turns > 0)
    if (at === -1) break
    next.splice(at, 1)
  }
  return next
}

/** Aggregate the last ten turns that have closed at least one step; an ongoing uncounted turn contributes nothing. */
function recentWindow(turns: readonly RecentTurnStats[]): SessionStatsTotals {
  const result = { ...WINDOW_ZERO }
  for (const entry of turns) {
    if (entry.turns === 0) continue
    for (const key of Object.keys(result) as (keyof SessionStatsTotals)[]) result[key] += entry[key]
  }
  return result
}

/**
 * Provider-reported completion tokens, guarded the way the window fold guards
 * node usage.
 * @param usage - the assistant/message event's optional usage record.
 * @returns the output-token count, or null when unreported or invalid.
 */
function usageOutputTokens(usage: unknown): number | null {
  if (typeof usage !== 'object' || usage === null) return null
  const value = (usage as { outputTokens?: unknown }).outputTokens
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** The `sessionStats` unit registered on `ctx.sessionProjections` (exported for the unit spec). */
export const sessionStatsProjectionDefinition = {
  key: 'sessionStats',
  stateVersion: 2,
  stateSchema: sessionStatsStateSchema,
  init: () => ({
    turns: 0,
    steps: 0,
    llmMs: 0,
    toolMs: 0,
    ttftMs: 0,
    ttftSteps: 0,
    decodeMs: 0,
    decodeTokens: 0,
    recentTurns: [],
    lastTurn: null,
    openStep: null,
    pendingCalls: {},
  }),
  apply: (state, event) => {
    // Every uninteresting event returns the same reference (Object.is gates the change feed).
    switch (event.type) {
      case 'step/start':
        return {
          ...state,
          openStep: { turn: event.data.turn, step: event.data.step, startTime: event.time, firstTokenTime: null },
        }
      case 'assistant/attempt': {
        const open = state.openStep
        if (open === null || open.turn !== event.data.turn || open.step !== event.data.step) return state
        const first = assistantStreamFirstTokenTime(event.data.stream) ?? null
        if (open.firstTokenTime !== null || first === null) return state
        return { ...state, openStep: { ...open, firstTokenTime: first } }
      }
      case 'assistant/message': {
        const open = state.openStep
        if (open === null || open.turn !== event.data.turn || open.step !== event.data.step) return state
        const firstToken = open.firstTokenTime ?? assistantStreamFirstTokenTime(event.data.stream) ?? null
        // One assembled message per step: closing the boundary means a
        // defensive duplicate cannot accrue twice.
        const llmMs = Math.max(0, event.time - open.startTime)
        const next: SessionStatsState = {
          ...state,
          llmMs: state.llmMs + llmMs,
          openStep: null,
          recentTurns: updateRecentTurn(state.recentTurns, open.turn, { llmMs }),
        }
        if (firstToken !== null) {
          const ttftMs = Math.max(0, firstToken - open.startTime)
          next.ttftMs += ttftMs
          next.ttftSteps += 1
          next.recentTurns = updateRecentTurn(next.recentTurns, open.turn, { ttftMs, ttftSteps: 1 })
          const outputTokens = usageOutputTokens(event.data.usage)
          if (outputTokens !== null) {
            const decodeMs = Math.max(0, event.time - firstToken)
            next.decodeMs += decodeMs
            next.decodeTokens += outputTokens
            next.recentTurns = updateRecentTurn(next.recentTurns, open.turn, { decodeMs, decodeTokens: outputTokens })
          }
        }
        return next
      }
      case 'tool/call':
        return { ...state, pendingCalls: { ...state.pendingCalls, [event.data.callId]: { startTime: event.time, turn: event.data.turn } } }
      case 'tool/result': {
        // Own-key check: callId is provider-minted (model/tool JSON boundary),
        // so a prototype property name ('constructor', 'toString') on a result
        // with no recorded call must read as unmatched, not as an inherited
        // function that would poison toolMs with NaN.
        const callId = event.data.message.source.callId
        const dispatched = Object.hasOwn(state.pendingCalls, callId) ? state.pendingCalls[callId] : undefined
        if (dispatched === undefined) return state
        const pendingCalls = Object.fromEntries(
          Object.entries(state.pendingCalls).filter(([id]) => id !== callId),
        )
        const toolMs = Math.max(0, event.time - dispatched.startTime)
        return {
          ...state,
          toolMs: state.toolMs + toolMs,
          pendingCalls,
          recentTurns: updateRecentTurn(state.recentTurns, dispatched.turn, { toolMs }),
        }
      }
      case 'step/end': {
        return {
          ...state,
          turns: state.lastTurn === event.data.turn ? state.turns : state.turns + 1,
          steps: state.steps + 1,
          lastTurn: event.data.turn,
          openStep: null,
          recentTurns: updateRecentTurn(state.recentTurns, event.data.turn, { steps: 1 }, true),
        }
      }
      case 'turn/end':
        // A call whose result never landed belongs to a cancelled or failed
        // turn; results always land within their turn, so drop the leftovers
        // instead of growing persisted state forever.
        {
          // A turn without a closed step never enters the window.
          const recentTurns = state.recentTurns.filter(entry => entry.turn !== event.data.turn || entry.turns > 0)
          if (Object.keys(state.pendingCalls).length === 0 && recentTurns.length === state.recentTurns.length) return state
          return { ...state, pendingCalls: {}, recentTurns }
        }
      default:
        return state
    }
  },
  wire: {
    viewSchema: sessionStatsSchema,
    view: state => ({
      turns: state.turns,
      steps: state.steps,
      llmMs: state.llmMs,
      toolMs: state.toolMs,
      ttftMs: state.ttftMs,
      ttftSteps: state.ttftSteps,
      decodeMs: state.decodeMs,
      decodeTokens: state.decodeTokens,
      recent10Turns: recentWindow(state.recentTurns),
    }),
    summary: false,
  },
} satisfies ProjectionDefinition<'sessionStats', SessionStatsState>
