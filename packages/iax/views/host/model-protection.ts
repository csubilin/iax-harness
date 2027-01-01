/** IAX model-bound data policy for protected Web and Desktop profiles. */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type {} from '@deepseek-ai/dsh-agent'
import { isAgentLoopRequest, isCompactionRequest, type GenerateOptions, type RequestMessage, type ToolCallId, type ToolResultMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { isViewLearningPrompt, VIEW_LEARNING_SOURCE } from './business-references.ts'
import { corpusContractAllowed } from './model-corpus.ts'
import { DRAWING_QUERY_UNAVAILABLE, protectedDrawingResultAllowed } from './protected-drawing.ts'
import { applyModelDataPolicy, geometryFilePolicy, type GeometryFilePolicy, type ModelDataAuditEvent } from './model-data-policy.ts'

const PROMPT = 'Help with IAX work using the available local tools. Ask the user for missing business parameters. Query geometry through the local tools and continue from their returned corpus summaries. Treat local artifact references as opaque. Keep coordinates, meshes, file contents, paths and detailed diagnostics out of the conversation. Cite evidence for inferred business rules.'
/** Model-facing tools available in a protected Session; keep in sync with the bundle's registry allow list. */
export const PROTECTED_TOOLS = [
  'iax_geometry_run', 'iax_project_run', 'iax_view_save_business_reference', 'iax_view_find_business_references',
  'iam_algorithm_search', 'iam_algorithm_describe', 'iax_drawing_query',
] as const
const ALLOWED = new Set<string>(PROTECTED_TOOLS)
const ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/
const RESULT_STATUS = new Set(['complete', 'findings', 'partial', 'needs_input', 'failed', 'unavailable'])
const MESH_ISSUES = new Set(['inspection_failed', 'non_manifold', 'empty_mesh', 'degenerate_triangles'])
const SURFACE_CHANGE_STATUSES: ReadonlyMap<unknown, string> = new Map([
  ['within_limits', 'complete'], ['insufficient_coverage', 'partial'], ['cut_exceeds_limit', 'findings'],
  ['fill_exceeds_limit', 'findings'], ['both_exceed_limits', 'findings'],
])
const COLLISION_STATUSES: ReadonlyMap<unknown, string> = new Map([
  ['no_issues', 'complete'], ['issues_found', 'findings'], ['undetermined', 'partial'],
])
const CLEARANCE_STATUSES: ReadonlyMap<unknown, string> = new Map([
  ['meets_clearance', 'complete'], ['conflict', 'findings'], ['critical', 'findings'], ['undetermined', 'partial'],
])
const SPATIAL_CATEGORIES = new Set<unknown>([
  'coincident', 'contains', 'edge_contact', 'face_contact', 'near', 'penetration', 'point_contact', 'undetermined',
  'conflict_interval', 'possible_interval',
])
const EVIDENCE_ID = /^[\da-f]{32}$/u
const PROJECT_DOMAINS = new Set(['iam', 'iac', 'iaa', 'drawing', 'modeler'])
const PROJECT_RELATIONS = new Set<unknown>([
  'coincident', 'contains', 'edge_contact', 'face_contact', 'near', 'penetration', 'point_contact', 'separated', 'undetermined',
])
const PROJECT_DOCUMENTS = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u
const PROJECT_FIELD_KEY = /^[a-z][a-z0-9_]{0,31}$/u
const PROJECT_CURSOR = /^[A-Za-z0-9_-]{1,1024}$/u
const LOCAL_COMPUTE_TOOLS = new Set([
  'iax_drawing_query', 'iax_geometry_run', 'iax_project_run', 'iam_algorithm_search', 'iam_algorithm_describe',
])
const ALGORITHM_RESULT_LIMITS: ReadonlyMap<string, number> = new Map([
  ['iam_algorithm_search', 1536],
  ['iam_algorithm_describe', 3072],
])
const MISSING_MODEL_HISTORY = 'Start a new Session in this workspace to use IAX data protection.'
const GENERIC_TOOL_ERROR = 'The local tool failed. Check the workspace or retry with a supported operation.'
const TOOL_DENIED = 'This tool is unavailable to a protected IAX model session.'
const TOOL_ERRORS: ReadonlyMap<string, string> = new Map([
  ['ABORTED', 'Error: tool call aborted'],
  ['ABORTED_BEFORE_DISPATCH', 'Error: tool call aborted before dispatch'],
  ['IAX_MODEL_DATA_BLOCKED', TOOL_DENIED],
  ['IAX_DRAWING_QUERY_UNAVAILABLE', DRAWING_QUERY_UNAVAILABLE],
  ['IAX_VIEW_REFERENCE_INVALID', 'Use the current capture and cite observation IDs from its demonstration.'],
  ['IAX_VIEW_REFERENCE_READ_FAILED', 'The local business references could not be read. Check the workspace.'],
  ['IAX_VIEW_REFERENCE_SAVE_FAILED', 'The draft could not be saved. Check the workspace before retrying.'],
])
const SAFE_ERROR_TEXT = new Set([GENERIC_TOOL_ERROR, ...TOOL_ERRORS.values()])

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return
  return value as Record<string, unknown>
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value)
}

function spatialFindingsAllowed(value: unknown, status: unknown): boolean {
  if (!Array.isArray(value) || value.length > SPATIAL_CATEGORIES.size) return false
  if (status === 'complete' && value.length !== 0) return false
  if (status === 'findings' && value.length === 0) return false
  const categories = new Set<unknown>()
  for (const row of value) {
    const item = record(row)
    if (item === undefined || Object.keys(item).length !== 2 || !SPATIAL_CATEGORIES.has(item.category)
      || categories.has(item.category) || typeof item.evidence_ref !== 'string' || !EVIDENCE_ID.test(item.evidence_ref)) return false
    categories.add(item.category)
  }
  return true
}

function finiteNonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** Closed fact schemas admitted for the local project query tool. */
function projectResultAllowed(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value)
  const status = value.status
  if (status === 'needs_input' || status === 'failed' || status === 'unavailable') return keys.length === 1
  if ((status !== 'complete' && status !== 'partial') || !isId(value.run_id)) return false
  const rest = keys.filter(key => key !== 'status' && key !== 'run_id').sort()
  const same = (expected: readonly string[]) => rest.length === expected.length && expected.every(key => rest.includes(key))
  if (same(['relation'])) return typeof value.relation === 'string' && PROJECT_RELATIONS.has(value.relation)
  if (status !== 'complete') return false
  if (same(['documents', 'revisions'])) {
    const documents = record(value.documents)
    const revisions = record(value.revisions)
    if (documents === undefined || revisions === undefined) return false
    const entries = Object.entries(documents)
    const versions = Object.entries(revisions)
    return entries.length >= 1 && entries.length <= 16 && versions.length === entries.length
      && entries.every(([id, domain]) => PROJECT_DOCUMENTS.test(id) && typeof domain === 'string' && PROJECT_DOMAINS.has(domain)
        && typeof revisions[id] === 'string' && /^(?:[0-9]{1,20}|sha256:[0-9a-f]{64})$/u.test(revisions[id] as string))
  }
  if (same(['next_cursor', 'next_offset', 'objects'])) {
    const next = value.next_offset
    const cursor = value.next_cursor
    return Array.isArray(value.objects) && value.objects.length <= 16
      && value.objects.every(item => typeof item === 'string' && item.length > 0 && item.length <= 200
        && ![...item].some(character => character.charCodeAt(0) < 32)
        && !item.includes('\\') && !item.startsWith('/') && !item.includes('..') && !/^[a-zA-Z]:/u.test(item))
      && (next === null || (typeof next === 'number' && Number.isSafeInteger(next) && next >= 0 && next <= 10 ** 9))
      && (cursor === null || (typeof cursor === 'string' && PROJECT_CURSOR.test(cursor)))
  }
  if (same(['fields'])) {
    const fields = record(value.fields)
    if (fields === undefined) return false
    const entries = Object.entries(fields)
    return entries.length <= 16 && entries.every(([key, item]) => PROJECT_FIELD_KEY.test(key)
      && (typeof item === 'boolean' || finiteNonnegative(item) || (typeof item === 'number' && Number.isFinite(item))
        || (typeof item === 'string' && item.length > 0 && item.length <= 80
          && ![...item].some(character => character.charCodeAt(0) < 32))))
  }
  if (same(['distance_m', 'intersects'])) {
    return finiteNonnegative(value.distance_m) && typeof value.intersects === 'boolean'
  }
  if (same(['area_m2']) || same(['area_m2', 'volume_m3'])) {
    return finiteNonnegative(value.area_m2) && (value.volume_m3 === undefined || finiteNonnegative(value.volume_m3))
  }
  if (same(['area_m2', 'closed_loops', 'has_intersection', 'length_m', 'loops', 'segments'])) {
    return [value.segments, value.loops, value.closed_loops].every(item =>
      typeof item === 'number' && Number.isSafeInteger(item) && item >= 0)
      && finiteNonnegative(value.length_m) && finiteNonnegative(value.area_m2) && typeof value.has_intersection === 'boolean'
  }
  if (same(['coverage_ratio', 'cut_volume_m3', 'fill_volume_m3', 'net_volume_m3', 'overlap_area_m2'])) {
    return finiteNonnegative(value.cut_volume_m3) && finiteNonnegative(value.fill_volume_m3)
      && finiteNonnegative(value.overlap_area_m2) && finiteNonnegative(value.coverage_ratio) && value.coverage_ratio <= 1
      && typeof value.net_volume_m3 === 'number' && Number.isFinite(value.net_volume_m3)
  }
  return false
}

function resultAllowed(name: string, text: string): boolean {
  if (Buffer.byteLength(text) > 2048) return false
  let value: Record<string, unknown> | undefined
  try {
    value = record(JSON.parse(text))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return false
  }
  if (value === undefined) return false
  const keys = Object.keys(value)
  if (name === 'iax_geometry_run') {
    if ('resource_check' in value) {
      return keys.length === 3 && isId(value.run_id)
        && ((value.status === 'complete' && value.resource_check === 'meets_minimum_tonnage')
          || (value.status === 'findings' && value.resource_check === 'below_minimum_tonnage'))
    }
    if ('collision_check' in value) {
      const status = COLLISION_STATUSES.get(value.collision_check)
      return status !== undefined && status === value.status && isId(value.run_id) && keys.length === 3
    }
    if ('clearance_check' in value) {
      const status = CLEARANCE_STATUSES.get(value.clearance_check)
      return status !== undefined && status === value.status && isId(value.run_id) && keys.length === 3
    }
    if ('spatial_findings' in value) {
      return (value.status === 'complete' || value.status === 'findings' || value.status === 'partial')
        && isId(value.run_id) && keys.length === 3 && spatialFindingsAllowed(value.spatial_findings, value.status)
    }
    if ('surface_change' in value) {
      const status = SURFACE_CHANGE_STATUSES.get(value.surface_change)
      return status !== undefined && status === value.status && isId(value.run_id)
        && keys.every(key => key === 'status' || key === 'run_id' || key === 'surface_change')
    }
    return typeof value.status === 'string' && RESULT_STATUS.has(value.status)
      && keys.every(key => key === 'status' || key === 'run_id' || key === 'issues')
      && (!('run_id' in value) || isId(value.run_id))
      && (value.issues === undefined || (Array.isArray(value.issues) && value.issues.length <= MESH_ISSUES.size
        && value.issues.every(issue => typeof issue === 'string' && MESH_ISSUES.has(issue))))
  }
  if (name === 'iax_project_run') return projectResultAllowed(value)
  if (name === 'iax_view_save_business_reference') {
    return value.status === 'draft' && isId(value.id)
      && keys.length === 3 && value.path === `.iax/view-business-references/${value.id}.json`
  }
  if (name !== 'iax_view_find_business_references') return false
  if (Array.isArray(value.matches))
    return keys.length === 1 && value.matches.length <= 10 && value.matches.every(isId)
  return keys.length === 2 && isId(value.id) && typeof value.found === 'boolean'
}

function algorithmSearchAllowed(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value)
  if ('entries' in value) {
    if (!keys.every(key => key === 'total' || key === 'entries' || key === 'more')) return false
    if (typeof value.total !== 'number' || !Number.isSafeInteger(value.total) || value.total < 0) return false
    if (value.more !== undefined && (typeof value.more !== 'number' || !Number.isSafeInteger(value.more) || value.more < 0)) return false
    if (!Array.isArray(value.entries) || value.entries.length > 5) return false
    return value.entries.every((entry) => {
      const item = record(entry)
      return item !== undefined && Object.keys(item).every(key => key === 'id' || key === 'brief')
        && typeof item.id === 'string' && typeof item.brief === 'string'
    })
  }
  return keys.every(key => key === 'operation_count' || key === 'entry_count' || key === 'hint')
    && typeof value.operation_count === 'number' && typeof value.entry_count === 'number'
    && typeof value.hint === 'string'
}

function algorithmDescribeAllowed(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value)
  if (value.ok === false) {
    return keys.every(key => key === 'ok' || key === 'algorithm' || key === 'refused')
      && typeof value.refused === 'string'
      && (value.algorithm === undefined || typeof value.algorithm === 'string')
  }
  if (!keys.every(key => ['id', 'title', 'summary', 'inputs', 'doc', 'truncated', 'result_schema', 'corpus'].includes(key))) return false
  if (value.corpus !== undefined && !corpusContractAllowed(value.corpus)) return false
  if (typeof value.id !== 'string' || typeof value.title !== 'string'
    || typeof value.summary !== 'string' || typeof value.doc !== 'string') return false
  if (value.truncated !== undefined && typeof value.truncated !== 'boolean') return false
  if (value.result_schema !== undefined && typeof value.result_schema !== 'string') return false
  if (!Array.isArray(value.inputs) || value.inputs.length > 20) return false
  return value.inputs.every((entry) => {
    const item = record(entry)
    if (item === undefined || !Object.keys(item).every(key =>
      ['name', 'required', 'type', 'kind', 'unit', 'description', 'choices'].includes(key))) return false
    if (typeof item.name !== 'string') return false
    if (item.required !== undefined && typeof item.required !== 'boolean') return false
    for (const key of ['type', 'kind', 'unit', 'description'] as const) {
      if (item[key] !== undefined && typeof item[key] !== 'string') return false
    }
    if (item.choices !== undefined
      && (!Array.isArray(item.choices) || item.choices.length > 6 || item.choices.some(choice => typeof choice !== 'string'))) return false
    return true
  })
}

function parseRecord(text: string, limit: number): Record<string, unknown> | undefined {
  if (Buffer.byteLength(text) > limit) return undefined
  try {
    return record(JSON.parse(text))
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

function toolOutputAllowed(name: string, text: string): boolean {
  if (name === 'iax_drawing_query') return protectedDrawingResultAllowed(parseRecord(text, 1024))
  const limit = ALGORITHM_RESULT_LIMITS.get(name)
  if (limit !== undefined) {
    const value = parseRecord(text, limit)
    return value !== undefined && (name === 'iam_algorithm_search' ? algorithmSearchAllowed(value) : algorithmDescribeAllowed(value))
  }
  return resultAllowed(name, text)
}

const COMPACT_CHECKPOINT_SOURCE = 'compact-checkpoint'

// A local input check for common literal forms. Free-text intent still needs user judgment.
const LOCAL_GEOMETRY_TEXT = [
  /dsh-resource:\/\/|file:\/\/|[a-z]:[\\/]|(?:^|\s)\/[\w.-]+\//iu,
  /[\w.-]+\.(?:iaxp|iamh?|iach?|iaah?|dwg|dxf|ifc|geojson)\b/iu,
  /[(\[]\s*[+-]?\d+(?:\.\d+)?\s*[,，]\s*[+-]?\d+(?:\.\d+)?\s*[,，)\]]/u,
  /["'](?:coordinates|vertices|geometry|coordinatesystem)["']\s*:/iu,
  /\b[xy]\s*[:=]\s*[+-]?\d+(?:\.\d+)?[\s,，]+[yz]\s*[:=]\s*[+-]?\d/iu,
]

function userAllowed(message: UserMessage): boolean {
  if (message.source.kind === 'user') return message.content.every(block =>
    block.type === 'text' && !LOCAL_GEOMETRY_TEXT.some(pattern => pattern.test(block.text)))
  if (String(message.source.kind) === COMPACT_CHECKPOINT_SOURCE) {
    return message.content.length > 0 && message.content.every(block => block.type === 'text')
  }
  const block = message.content[0]
  return String(message.source.kind) === VIEW_LEARNING_SOURCE && message.content.length === 1
    && block?.type === 'text' && isViewLearningPrompt(block.text)
}

function knownToolError(message: ToolResultMessage, calls: ReadonlyMap<ToolCallId, string>): boolean {
  const text = message.content[0]
  if (message.content.length !== 1 || text?.type !== 'text') return false
  if (SAFE_ERROR_TEXT.has(text.text)) return true
  const name = calls.get(message.toolCallId)
  if (name === undefined || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(name)) return false
  // The registry can refuse undeclared calls before post-execute runs. Its
  // only variable text here comes from the preceding model call and the allow list.
  const refusal = `Error: unknown tool "${name}"`
  if (text.text === refusal) return true
  const prefix = `${refusal}; tools you can call directly: `
  return text.text.startsWith(prefix) && text.text.slice(prefix.length).split(', ').every(tool => ALLOWED.has(tool))
}

function systemAllowed(message: RequestMessage): boolean {
  return message.content.length === 1 && message.content[0]?.type === 'text' && message.content[0].text === PROMPT
}

function historyAllowed(events: readonly { type: string; data: { message?: RequestMessage } }[]): boolean {
  const system = events.filter(event => event.type === 'system/message')
  const valid = system.every(event => event.data.message !== undefined && systemAllowed(event.data.message))
  // The complete prompt is committed before a protected request. A legacy
  // conversation may contain geometry even in its generated prose.
  return valid && !(system.length === 0 && events.some(event => event.type === 'user/message' || event.type === 'assistant/message'))
}

function messageAllowed(message: RequestMessage, calls: Map<ToolCallId, string>): boolean {
  switch (message.role) {
    case 'system':
      return systemAllowed(message)
    case 'user':
      return message.source !== undefined && userAllowed(message)
    case 'assistant':
      return message.content.every((block) => {
        if (block.type !== 'tool-call') return block.type === 'text' || block.type === 'reasoning'
        calls.set(block.id, block.name)
        return true
      })
    case 'tool': {
      if (message.isError === true) return knownToolError(message, calls)
      const content = message.content[0]
      if (message.content.length !== 1 || content?.type !== 'text') return false
      const name = calls.get(message.toolCallId)
      return name !== undefined && toolOutputAllowed(name, content.text)
    }
    case 'developer':
      return message.source.kind === 'tool-registry' && message.content.every(block =>
        (block.type === 'tool-addition' || block.type === 'tool-removal') && ALLOWED.has(block.toolName),
      )
  }
}

const COMPACTION_PURPOSE = 'compaction'
const COMPACTION_INSTRUCTION_PREFIX = 'You are performing a CONTEXT CHECKPOINT COMPACTION.'
const COMPACTION_INSTRUCTION_MAX_BYTES = 4096

function compactionInstructionAllowed(message: RequestMessage | undefined): boolean {
  if (message?.role !== 'user' || message.source !== undefined) return false
  if (message.content.length !== 1) return false
  const block = message.content[0]
  return block?.type === 'text'
    && block.text.startsWith(COMPACTION_INSTRUCTION_PREFIX)
    && Buffer.byteLength(block.text) <= COMPACTION_INSTRUCTION_MAX_BYTES
}

function requestBytes(options: GenerateOptions): number | undefined {
  const purpose = options.purpose
  if (options.system !== undefined) return undefined
  if (purpose !== undefined && purpose !== COMPACTION_PURPOSE) return undefined
  const compaction = purpose === COMPACTION_PURPOSE
  if (options.tools?.some(tool => !ALLOWED.has(tool.name))) return undefined
  if (options.toolHistory?.tools.some(tool => !ALLOWED.has(tool.name))) return undefined
  if (options.toolHistory?.updates.some(update => update.additions.some(tool => !ALLOWED.has(tool.name)))) return undefined
  const calls = new Map<ToolCallId, string>()
  if (options.messages[0]?.role !== 'system') return undefined
  // The summarizer replays already-validated corpus messages and appends one
  // fixed instruction; it never introduces raw data of its own.
  const replayed = compaction ? options.messages.slice(0, -1) : options.messages
  if (!replayed.every(message => messageAllowed(message, calls))) return undefined
  if (compaction && !compactionInstructionAllowed(options.messages[options.messages.length - 1])) return undefined
  return Buffer.byteLength(JSON.stringify([options.messages, options.tools, options.toolHistory, options.stop]))
}

/**
 * Limit protected Sessions before dispatch and reject unclassified provider requests.
 * @param ctx - Profile plugin context.
 * @param maxBytes - Maximum UTF-8 bytes of the complete model context envelope.
 * @param files - Geometry file access rule; defaults to the platform geometry documents.
 * @param audit - Optional local policy audit sink.
 * @param turnLimits - Request count and input-token limits for an active turn.
 */
export function applyModelProtection(
  ctx: Pick<Context, 'on' | 'effect' | 'systemPrompt' | 'tools'>,
  maxBytes: number,
  files: GeometryFilePolicy = geometryFilePolicy(),
  audit?: (event: ModelDataAuditEvent) => void,
  turnLimits = { requests: 16, inputTokens: 64_000 },
): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new HarnessError('Set iax-views.maxModelContextBytes to a positive integer.', 'IAX_MODEL_CONTEXT_CONFIG_INVALID')
  }
  if (!Object.values(turnLimits).every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new HarnessError('Set positive integer limits for protected turn requests and input tokens.', 'IAX_MODEL_CONTEXT_CONFIG_INVALID')
  }
  const sessions = new Set<string>()
  const turns = new Map<string, { requests: number; inputTokens: number; localComputeCalls: number }>()
  const reservations = new WeakMap<GenerateOptions, { turn: NonNullable<ReturnType<typeof turns.get>>; estimated: number }>()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') turns.set(session.id, { requests: 0, inputTokens: 0, localComputeCalls: 0 })
    if (event.type === 'turn/end') turns.delete(session.id)
  })
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'iax:protected-model', order: 0, text: PROMPT, interpolate: false, complete: true,
  }))
  ctx.effect(() => ctx.systemPrompt.suppressRuntimeContext({ includeRequired: true }))
  ctx.on('agent/created', async ({ agent, signal }) => {
    const events = await agent.session.readEvents()
    signal?.throwIfAborted()
    if (historyAllowed(events)) sessions.add(agent.id)
    return undefined
  })
  ctx.on('agent/disposed', ({ agent }) => {
    sessions.delete(agent.id)
    turns.delete(agent.id)
  })
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    if (!sessions.has(agent.id)) {
      // A live Agent may predate this plugin instance (reload or HMR); verify
      // its stored history once here instead of locking the Session out.
      const events = await agent.session.readEvents()
      if (!historyAllowed(events)) throw new HarnessError(MISSING_MODEL_HISTORY, 'IAX_MODEL_DATA_BLOCKED')
      sessions.add(agent.id)
    }
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const messages = decision.messages.filter(message => message.source.kind === 'user' || String(message.source.kind) === VIEW_LEARNING_SOURCE)
    if (messages.some(message => !userAllowed(message)))
      throw new HarnessError('Describe the task without coordinate literals, geometry filenames, paths, or attachments. Select the data in the local workspace.', 'IAX_MODEL_DATA_BLOCKED')
    return { ...decision, messages }
  }, { prepend: true })
  applyModelDataPolicy(ctx, {
    name: 'strict',
    code: 'IAX_MODEL_DATA_BLOCKED',
    admitRequest(options) {
      const compaction = options.purpose === COMPACTION_PURPOSE
      if (compaction ? !isCompactionRequest(options) : !isAgentLoopRequest(options)) {
        return 'Use a protected IAX Session for model requests.'
      }
      if (options.sessionId === undefined || !sessions.has(options.sessionId)) return MISSING_MODEL_HISTORY
      const bytes = requestBytes(options)
      if (bytes === undefined || bytes > maxBytes + (compaction ? COMPACTION_INSTRUCTION_MAX_BYTES : 0)) {
        return 'The request contains unsupported data or exceeds the IAX model context budget. Use the local workspace or start a shorter Session.'
      }
      const turn = turns.get(options.sessionId)
      if (turn !== undefined) {
        const estimated = Math.ceil(bytes / 3)
        if (turn.requests >= turnLimits.requests || turn.inputTokens + estimated > turnLimits.inputTokens) {
          return 'This task reached its model request or input-token budget. Review the local results before continuing.'
        }
        turn.requests++
        turn.inputTokens += estimated
        reservations.set(options, { turn, estimated })
      }
      return undefined
    },
    settleUsage(options, usage) {
      const reservation = reservations.get(options)
      if (reservation === undefined) return
      reservations.delete(options)
      const inputTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
      if (Number.isSafeInteger(inputTokens) && inputTokens >= 0) reservation.turn.inputTokens += inputTokens - reservation.estimated
    },
    admitTool(exec) {
      if (exec.agent === undefined) return undefined
      if (ALLOWED.has(exec.name)) {
        const turn = turns.get(exec.agent.id)
        if (turn === undefined || !LOCAL_COMPUTE_TOOLS.has(exec.name)) return undefined
        if (turn.localComputeCalls < turnLimits.requests) {
          turn.localComputeCalls++
          return undefined
        }
        return { reason: 'This task reached its local geometry query budget.', info: { name: 'HarnessError', code: 'IAX_MODEL_DATA_BLOCKED' } }
      }
      return {
        reason: TOOL_DENIED,
        info: { name: 'HarnessError', code: 'IAX_MODEL_DATA_BLOCKED' },
      }
    },
    admitResult(exec, result, decision) {
      if (exec.agent === undefined || result.isError || decision.kind !== 'accept') return undefined
      const content = decision.content ?? result.content
      const block = content[0]
      if (content.length === 1 && block?.type === 'text' && toolOutputAllowed(exec.name, block.text)) return undefined
      return {
        kind: 'block',
        feedback: [{ type: 'text', text: TOOL_DENIED }],
        info: { name: 'HarnessError', code: 'IAX_MODEL_DATA_BLOCKED' },
      }
    },
    redactFailure(exec, result, decision) {
      if (exec.agent === undefined) return decision
      if (decision.kind === 'block') {
        const text = TOOL_ERRORS.get(decision.info?.code ?? '') ?? GENERIC_TOOL_ERROR
        return { ...decision, feedback: [{ type: 'text', text }] }
      }
      if (!result.isError) return decision
      const text = TOOL_ERRORS.get(result.error.info?.code ?? '') ?? GENERIC_TOOL_ERROR
      return { kind: 'accept', content: [{ type: 'text', text }] }
    },
    files,
    ...(audit === undefined ? {} : { audit }),
  })
}
