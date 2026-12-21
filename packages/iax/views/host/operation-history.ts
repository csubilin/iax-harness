/** Bounded evidence from accepted editor events, in Host receipt order. */
import type { EventSource, SelectionSnapshot, ViewEvent, ViewObjectRef } from './events.js'

const HISTORY_LIMIT = 60
const EVIDENCE_BYTES = 24 * 1024
const REF_LIMIT = 4

interface OperationFact {
  id: number
  kind: string
  source: EventSource
  instance: string
  eventId: string
  sequence: number
  revision?: number
  selection?: {
    version: number
    count: number
    complete: boolean
    truncated: boolean
    refs: ViewObjectRef[]
  }
  edit?: {
    operation: string
    before?: string
    after?: string
    message?: string
    truncated: boolean
    refs: ViewObjectRef[]
  }
}

function sampleRefs(refs: ViewObjectRef[]): ViewObjectRef[] {
  return refs.slice(0, REF_LIMIT)
}

/** Maintains one document's recent observations across editor instances. */
export class OperationHistory {
  private readonly facts: OperationFact[] = []
  private lastId = 0
  private rejectedCount = 0

  /** Number of editor events refused before admission. */
  get rejected(): number {
    return this.rejectedCount
  }

  /** @param count - Refused or excess events in the transport batch. */
  reject(count: number): void {
    this.rejectedCount += count
  }

  /**
   * Record one admitted fact. Selection pages update their original observation.
   * @param event - Accepted editor event.
   * @param source - Transport that delivered it.
   * @param instance - Host-issued editor instance ID.
   * @param selection - Current selection assembly for this document.
   */
  record(event: ViewEvent, source: EventSource, instance: string, selection: SelectionSnapshot | null): void {
    if (event.selection !== undefined) {
      if (selection?.instanceId !== instance || selection.version !== event.selection.version) return
      const summary = {
        version: selection.version,
        count: selection.count,
        complete: selection.complete,
        truncated: selection.truncated || selection.refs.length > REF_LIMIT,
        refs: sampleRefs(selection.refs),
      }
      const existing = this.facts.find(fact => fact.instance === instance && fact.selection?.version === summary.version)
      if (existing !== undefined) {
        existing.selection = summary
        return
      }
      this.append(event, source, instance, { selection: summary })
      return
    }

    const edit = event.edit
    if (edit === undefined) {
      this.append(event, source, instance, {})
      return
    }
    this.append(event, source, instance, {
      edit: {
        ...edit,
        truncated: edit.truncated || edit.refs.length > REF_LIMIT,
        refs: sampleRefs(edit.refs),
      },
    })
  }

  private append(
    event: ViewEvent, source: EventSource, instance: string,
    details: Pick<OperationFact, 'selection' | 'edit'>,
  ): void {
    this.facts.push({
      id: ++this.lastId, kind: event.kind, source, instance, eventId: event.eventId,
      sequence: event.sequence,
      ...(event.revision === undefined ? {} : { revision: event.revision }),
      ...details,
    })
    if (this.facts.length > HISTORY_LIMIT) this.facts.shift()
  }

  /**
   * Freeze a byte-bounded suffix so later editor events cannot change cited observations.
   * @returns Chronological facts and the count of older observations omitted.
   */
  snapshot(): { facts: readonly OperationFact[]; omitted: number } {
    let bytes = 2
    let start = this.facts.length
    while (start > 0) {
      const next = Buffer.byteLength(JSON.stringify(this.facts[start - 1])) + 1
      if (bytes + next > EVIDENCE_BYTES) break
      bytes += next
      start -= 1
    }
    const facts = this.facts.slice(start).map(fact => ({ ...fact }))
    return { facts, omitted: this.lastId - facts.length }
  }
}
