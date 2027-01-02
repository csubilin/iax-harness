/** Model-facing counts and continuation state for the calling Session's open drawing. */
import { randomUUID } from 'node:crypto'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { DrawingEntityQueryParameters } from './drawing-entity-query.js'

const PAGE_SIZE = 32
const CLASSES = {
  AcDbLine: 'line',
  AcDbPolyline: 'polyline',
  AcDb2dPolyline: 'polyline',
  AcDb3dPolyline: 'polyline',
  AcDbCircle: 'circle',
  AcDbArc: 'arc',
  AcDbText: 'text',
  AcDbMText: 'text',
  AcDbBlockReference: 'block',
} as const
const CATEGORIES = new Set<string>([...Object.values(CLASSES), 'other'])
const CURSOR_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
export const DRAWING_QUERY_UNAVAILABLE = 'The drawing query could not continue. Open the drawing or start a new query for the current view.'

type Source = DrawingEntityQueryParameters['source']
type Cursor = Pick<DrawingEntityQueryParameters, 'after_handle' | 'document_digest' | 'selection_version'>
type CursorId = Branded<'IaxDrawingCursorId'>

interface Binding {
  readonly key: string
  query(parameters: DrawingEntityQueryParameters, signal: AbortSignal): Promise<unknown>
}

interface DrawingRead {
  readonly source: Source
  readonly binding: string
  next?: { id: CursorId; cursor: Cursor }
  busy: boolean
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function unsignedCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= PAGE_SIZE
}

/**
 * Validate the closed set of fields that a protected drawing result may disclose.
 * @param value - Candidate result in the model request or pending tool output.
 * @returns Whether the counts, categories and cursor are valid.
 */
export function protectedDrawingResultAllowed(value: unknown): boolean {
  const result = record(value)
  if (result === undefined || !Object.keys(result).every(key => ['count', 'categories', 'cursor'].includes(key))) return false
  if (!unsignedCount(result.count)) return false
  if (result.cursor !== undefined && (typeof result.cursor !== 'string' || !CURSOR_ID.test(result.cursor))) return false
  const categories = record(result.categories)
  if (categories === undefined) return false
  let count = 0
  for (const [category, amount] of Object.entries(categories)) {
    if (!CATEGORIES.has(category) || !unsignedCount(amount) || amount === 0) return false
    count += amount
  }
  return count === result.count
}

function unavailable(): HarnessError {
  return new HarnessError(DRAWING_QUERY_UNAVAILABLE, 'IAX_DRAWING_QUERY_UNAVAILABLE')
}

function projectPage(value: unknown, source: Source, previous: Cursor | undefined) {
  const data = record(value)
  const entities = data?.entities
  if (!Array.isArray(entities) || entities.length > PAGE_SIZE) throw unavailable()
  const categories: Record<string, number> = {}
  for (const entity of entities) {
    const name = record(entity)?.class
    const category = typeof name === 'string' && Object.hasOwn(CLASSES, name) ? CLASSES[name as keyof typeof CLASSES] : 'other'
    categories[category] = (categories[category] ?? 0) + 1
  }
  const page = record(data?.page)
  const after = page?.next_after_handle
  const digest = data?.document_digest
  const version = data?.selection_version
  if (previous !== undefined && (digest !== previous.document_digest
    || (source === 'selection' && version !== previous.selection_version))) throw unavailable()
  if (after === undefined || after === null || after === '') return { count: entities.length, categories }
  if (entities.length === 0 || typeof after !== 'string' || after.length > 4096 || after === previous?.after_handle
    || typeof digest !== 'string' || digest.length === 0 || digest.length > 4096
    || (source === 'selection' && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0))) throw unavailable()
  const cursor: Cursor = { after_handle: after, document_digest: digest }
  if (typeof version === 'number' && source === 'selection') cursor.selection_version = version
  return { count: entities.length, categories, next: { id: brandString<CursorId>(randomUUID()), cursor } }
}

/**
 * Create a query tool and its per-turn cursor owner for one drawing domain.
 * @param bindingFor - Resolves the calling Session's current local view.
 * @returns The registered tool and operations for clearing expired queries.
 */
export function protectedDrawingQuery(bindingFor: (sessionId: string) => Binding | undefined) {
  const reads = new Map<string, DrawingRead>()
  return {
    endTurn(sessionId: string): void { reads.delete(sessionId) },
    close(): void { reads.clear() },
    tool: {
      name: 'iax_drawing_query',
      description: 'Count entity categories in the current drawing or selection. Start with source. If a page returns a cursor, pass only that cursor to continue the same query.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: { source: { enum: ['document', 'selection'], type: 'string' }, cursor: { type: 'string' } },
      },
      output: {
        schema: { type: 'object' },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(input: unknown, exec: { agent?: { id: string }; signal: AbortSignal }) {
        const id = exec.agent?.id
        const args = record(input)
        const source = args?.source
        const cursor = args?.cursor
        if (id === undefined || args === undefined || Object.keys(args).length !== 1) throw unavailable()
        const binding = bindingFor(id)
        if (binding === undefined) throw unavailable()
        let read = reads.get(id)
        const previous = read?.next?.cursor
        if (read === undefined) {
          if (source !== 'document' && source !== 'selection') throw unavailable()
          read = { source, binding: binding.key, busy: false }
          reads.set(id, read)
        } else if (read.next === undefined || read.next.id !== cursor || read.binding !== binding.key || read.busy) {
          throw unavailable()
        }
        read.busy = true
        try {
          const page = await binding.query({
            source: read.source, limit: PAGE_SIZE, max_bytes: 4 * 1024 * 1024, expand_blocks: true, ...previous,
          }, exec.signal)
          exec.signal.throwIfAborted()
          if (reads.get(id) !== read || bindingFor(id)?.key !== read.binding) throw unavailable()
          const result = projectPage(page, read.source, previous)
          if (result.next === undefined) delete read.next
          else read.next = result.next
          return { count: result.count, categories: result.categories, ...(result.next === undefined ? {} : { cursor: result.next.id }) }
        } catch (error) {
          if (previous === undefined && reads.get(id) === read) reads.delete(id)
          if (exec.signal.aborted) throw error
          throw unavailable()
        } finally {
          read.busy = false
        }
      },
    },
  }
}
