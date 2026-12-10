/** Stateful reconstruction of historical tool definitions for request projection. */

import type { MessageId, ToolHistory, ToolSchema } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { SessionEvent, SessionSeq } from './types.ts'

type HeaderEvent = SessionEvent<'request/header'>
interface Declaration {
  header: HeaderEvent
  index: number
}

function definition({ header, index }: Declaration): ToolSchema {
  // The index was resolved in this immutable header when the declaration was admitted.
  return header.data.header.tools![index]!
}

/** Folds committed headers and developer messages independently of model capability. */
export class ToolHistoryProjection {
  private readonly headers = new Map<SessionSeq, HeaderEvent>()
  private declared = new Map<string, Declaration>()
  private available = new Set<string>()
  private baseline: HeaderEvent | undefined
  private active: HeaderEvent | undefined
  private updates: { messageId: MessageId; additions: Declaration[] }[] = []
  private snapshotRef: WeakRef<ToolHistory> | undefined

  /**
   * Consume the next committed event in log order.
   * @param event - a session event, including inherited events during restoration.
   */
  apply(event: SessionEvent): void {
    if (event.type === 'request/header') {
      const data = event.data
      const tools = data.header.tools ?? []
      this.headers.set(event.seq, event)
      const redeclared = tools.some((tool) => {
        const before = this.declared.get(tool.name)
        return before !== undefined && JSON.stringify(definition(before)) !== JSON.stringify(tool)
      })
      if (this.baseline === undefined || data.reason === 'series' || data.startsSeries || redeclared) {
        this.baseline = event
        this.declared = new Map(tools.map((tool, index) => [tool.name, { header: event, index }]))
        this.available = new Set(this.declared.keys())
        this.updates = []
        this.snapshotRef = undefined
      }
      this.active = event
    } else if (event.type === 'developer/message') {
      const { message, headerSeq } = event.data
      const header = headerSeq === undefined ? undefined : this.headers.get(headerSeq)
      const tools = header?.data.header.tools ?? []
      const additions = message.content.flatMap((block) => {
        if (block.type !== 'tool-addition') return []
        const index = tools.findIndex(tool => tool.name === block.toolName)
        if (header === undefined || index < 0) throw new Error(`tool history: missing definition for ${block.toolName}`)
        return [{ header, index }]
      })
      for (const ref of additions) this.declared.set(tools[ref.index]!.name, ref)
      for (const block of message.content) {
        if (block.type === 'tool-addition') this.available.add(block.toolName)
        else if (block.type === 'tool-removal') this.available.delete(block.toolName)
      }
      this.updates.push({ messageId: message.id, additions })
      this.snapshotRef = undefined
    }
  }

  /**
   * Resolve the current series' tool definitions. Held snapshots remain immutable across writes.
   * @returns initial declarations and historically resolved additions for the current series.
   */
  snapshot(): ToolHistory {
    const active = this.active?.data.header.tools ?? []
    // Sessions written before tool-update emission have headers without matching updates.
    if (active.length !== this.available.size || active.some(tool => !this.available.has(tool.name))) {
      return deepFreeze({ tools: active, updates: [] })
    }
    const held = this.snapshotRef?.deref()
    if (held !== undefined) return held
    const history = deepFreeze({
      tools: this.baseline?.data.header.tools ?? [],
      updates: this.updates.map(({ messageId, additions }) => ({ messageId, additions: additions.map(definition) })),
    })
    this.snapshotRef = new WeakRef(history)
    return history
  }
}
