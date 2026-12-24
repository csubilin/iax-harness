/** IAX model-bound data policy for protected Web and Desktop profiles. */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type {} from '@deepseek-ai/dsh-agent'
import { isAgentLoopRequest, type GenerateOptions, type RequestMessage, type ToolCallId, type ToolResultMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { isViewLearningPrompt, VIEW_LEARNING_SOURCE } from './business-references.ts'
import { corpusAllowed, corpusContractAllowed } from './model-corpus.ts'
import { applyModelDataPolicy, geometryFilePolicy, type GeometryFilePolicy, type ModelDataAuditEvent } from './model-data-policy.ts'

const PROMPT = 'Help with IAX work using the available local tools. Ask the user for missing business parameters. Query geometry through the local tools and continue from their returned corpus summaries. Treat local artifact references as opaque. Keep coordinates, meshes, file contents, paths and detailed diagnostics out of the conversation. Cite evidence for inferred business rules.'
/** Model-facing tools available in a protected Session; keep in sync with the bundle's registry allow list. */
export const PROTECTED_TOOLS = [
  'iax_geometry_run', 'iax_view_save_business_reference', 'iax_view_find_business_references',
  'iam_algorithm_search', 'iam_algorithm_describe', 'iam_algorithm_run',
  'iam_mine_describe', 'describe_drawing', 'iam_program_run', 'iam_workflow_run',
] as const
const ALLOWED = new Set<string>(PROTECTED_TOOLS)
const ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/
const RESULT_STATUS = new Set(['complete', 'findings', 'partial', 'needs_input', 'failed', 'unavailable'])
const ALGORITHM_RESULT_LIMITS: ReadonlyMap<string, number> = new Map([
  ['iam_algorithm_search', 1536],
  ['iam_algorithm_describe', 3072],
  ['iam_algorithm_run', 2048],
])
const MISSING_MODEL_HISTORY = 'Start a new Session in this workspace to use IAX data protection.'
const GENERIC_TOOL_ERROR = 'The local tool failed. Check the workspace or retry with a supported operation.'
const TOOL_DENIED = 'This tool is unavailable to a protected IAX model session.'
const TOOL_ERRORS: ReadonlyMap<string, string> = new Map([
  ['ABORTED', 'Error: tool call aborted'],
  ['ABORTED_BEFORE_DISPATCH', 'Error: tool call aborted before dispatch'],
  ['IAX_MODEL_DATA_BLOCKED', TOOL_DENIED],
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

function resultAllowed(text: string): boolean {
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
  if (typeof value.status === 'string' && RESULT_STATUS.has(value.status))
    return keys.every(key => key === 'status' || key === 'run_id') && (!('run_id' in value) || isId(value.run_id))
  if (value.status === 'draft' && isId(value.id))
    return keys.length === 3 && value.path === `.iax/view-business-references/${value.id}.json`
  if (Array.isArray(value.matches))
    return keys.length === 1 && value.matches.length <= 10 && value.matches.every(isId)
  return keys.length === 2 && isId(value.id) && typeof value.found === 'boolean'
}

function isPrimitive(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function noArrays(value: unknown, depth: number): boolean {
  if (isPrimitive(value)) return true
  if (depth >= 6 || Array.isArray(value)) return false
  if (typeof value !== 'object' || value === null) return false
  const fields = value as Record<string, unknown>
  const keys = Object.keys(fields)
  if (keys.length > 24) return false
  return keys.every(key => key.length <= 80 && noArrays(fields[key], depth + 1))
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

function questionsAllowed(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 10) return false
  return value.every((entry) => {
    const item = record(entry)
    if (item === undefined) return false
    if (!Object.keys(item).every(key =>
      ['parameter', 'kind', 'means', 'reason', 'choices', 'suggested'].includes(key))) return false
    if (typeof item.parameter !== 'string') return false
    for (const key of ['kind', 'means', 'reason'] as const) {
      if (item[key] !== undefined && typeof item[key] !== 'string') return false
    }
    if (item.choices !== undefined
      && (!Array.isArray(item.choices) || item.choices.length > 8 || !item.choices.every(isPrimitive))) return false
    return item.suggested === undefined || isPrimitive(item.suggested)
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

function corpusToolResultAllowed(text: string): boolean {
  const value = parseRecord(text, 8192)
  if (value === undefined) return false
  const keys = Object.keys(value)
  if (value.ok === true) return keys.every(key => key === 'ok' || key === 'corpus') && corpusAllowed(value.corpus)
  if (value.ok === false) return keys.every(key => key === 'ok' || key === 'refused') && typeof value.refused === 'string'
  return false
}

function programRunResultAllowed(text: string): boolean {
  const value = parseRecord(text, 8192)
  if (value === undefined) return false
  const keys = Object.keys(value)
  if (!keys.every(key => ['ok', 'exit_code', 'timeout', 'corpus', 'record', 'needs_input', 'algorithm', 'questions', 'refused'].includes(key))) return false
  if (value.needs_input === true) {
    return value.ok === false && typeof value.refused === 'string' && questionsAllowed(value.questions)
      && (value.algorithm === undefined || typeof value.algorithm === 'string')
  }
  if (typeof value.ok !== 'boolean') return false
  if (value.exit_code !== undefined && typeof value.exit_code !== 'number') return false
  if (value.timeout !== undefined && typeof value.timeout !== 'boolean') return false
  if (!corpusAllowed(value.corpus)) return false
  if (value.record !== undefined) {
    const entry = record(value.record)
    if (entry === undefined || !Object.keys(entry).every(key => key === 'recorded' || key === 'id')) return false
    if (entry.recorded !== undefined && typeof entry.recorded !== 'boolean') return false
    if (entry.id !== undefined && typeof entry.id !== 'string') return false
  }
  return true
}

function workflowRunResultAllowed(text: string): boolean {
  const value = parseRecord(text, 8192)
  if (value === undefined) return false
  const keys = Object.keys(value)
  if (!keys.every(key => ['ok', 'workflow', 'corpus', 'refused', 'truncated', 'needs_input', 'questions'].includes(key))) return false
  if (value.workflow !== undefined && typeof value.workflow !== 'string') return false
  if (value.truncated !== undefined && typeof value.truncated !== 'boolean') return false
  if (value.needs_input === true) {
    return value.ok === false && questionsAllowed(value.questions)
      && (value.refused === undefined || typeof value.refused === 'string')
  }
  if (value.ok === true) return corpusAllowed(value.corpus) && value.refused === undefined && value.questions === undefined
  return value.ok === false && typeof value.refused === 'string' && value.corpus === undefined && value.questions === undefined
}


function algorithmRunAllowed(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value)
  const allowed = ['ok', 'algorithm', 'algorithm_source', 'needs_input', 'questions', 'refused', 'result', 'truncated', 'corpus']
  if (!keys.every(key => allowed.includes(key))) return false
  for (const key of ['algorithm', 'algorithm_source', 'refused'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'string') return false
  }
  if (value.ok === false && value.needs_input === true) {
    if (!Array.isArray(value.questions) || value.questions.length > 10) return false
    return value.questions.every((entry) => {
      const item = record(entry)
      if (item === undefined) return false
      if (!Object.keys(item).every(key =>
        ['parameter', 'kind', 'means', 'reason', 'choices', 'suggested'].includes(key))) return false
      if (typeof item.parameter !== 'string') return false
      for (const key of ['kind', 'means', 'reason'] as const) {
        if (item[key] !== undefined && typeof item[key] !== 'string') return false
      }
      if (item.choices !== undefined
        && (!Array.isArray(item.choices) || item.choices.length > 8 || !item.choices.every(isPrimitive))) return false
      return item.suggested === undefined || isPrimitive(item.suggested)
    })
  }
  if (value.ok === false) {
    return typeof value.refused === 'string' && value.result === undefined && value.questions === undefined
  }
  if (value.ok !== true) return false
  if (value.truncated !== undefined && typeof value.truncated !== 'boolean') return false
  if (value.corpus !== undefined && !corpusAllowed(value.corpus)) return false
  return (value.result !== undefined || value.corpus !== undefined)
    && (value.result === undefined || noArrays(value.result, 0))
}

function algorithmResultAllowed(name: string, text: string): boolean {
  const limit = ALGORITHM_RESULT_LIMITS.get(name)
  if (limit === undefined || Buffer.byteLength(text) > limit) return false
  let value: Record<string, unknown> | undefined
  try {
    value = record(JSON.parse(text))
  } catch (error) {
    if (error instanceof SyntaxError) return false
    throw error
  }
  if (value === undefined) return false
  if (name === 'iam_algorithm_search') return algorithmSearchAllowed(value)
  if (name === 'iam_algorithm_describe') return algorithmDescribeAllowed(value)
  return algorithmRunAllowed(value)
}

const COMPACT_CHECKPOINT_SOURCE = 'compact-checkpoint'

function userAllowed(message: UserMessage): boolean {
  if (message.source.kind === 'user') return message.content.every(block => block.type === 'text')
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
      if (name !== undefined && ALGORITHM_RESULT_LIMITS.has(name)) return algorithmResultAllowed(name, content.text)
      if (name === 'iam_mine_describe' || name === 'describe_drawing') return corpusToolResultAllowed(content.text)
      if (name === 'iam_program_run') return programRunResultAllowed(content.text)
      if (name === 'iam_workflow_run') return workflowRunResultAllowed(content.text)
      return resultAllowed(content.text)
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

function requestAllowed(options: GenerateOptions, maxBytes: number): boolean {
  const purpose = options.purpose
  if (options.system !== undefined) return false
  if (purpose !== undefined && purpose !== COMPACTION_PURPOSE) return false
  const compaction = purpose === COMPACTION_PURPOSE
  if (options.tools?.some(tool => !ALLOWED.has(tool.name))) return false
  if (options.toolHistory?.tools.some(tool => !ALLOWED.has(tool.name))) return false
  if (options.toolHistory?.updates.some(update => update.additions.some(tool => !ALLOWED.has(tool.name)))) return false
  const calls = new Map<ToolCallId, string>()
  if (options.messages[0]?.role !== 'system') return false
  // The summarizer replays already-validated corpus messages and appends one
  // fixed instruction; it never introduces raw data of its own.
  const replayed = compaction ? options.messages.slice(0, -1) : options.messages
  if (!replayed.every(message => messageAllowed(message, calls))) return false
  if (compaction && !compactionInstructionAllowed(options.messages[options.messages.length - 1])) return false
  const budget = maxBytes + (compaction ? COMPACTION_INSTRUCTION_MAX_BYTES : 0)
  return Buffer.byteLength(JSON.stringify([options.messages, options.tools, options.toolHistory, options.stop])) <= budget
}

/**
 * Limit protected Sessions before dispatch and reject unclassified provider requests.
 * @param ctx - Profile plugin context.
 * @param maxBytes - Maximum UTF-8 bytes of the complete model context envelope.
 * @param files - Geometry file access rule; defaults to the platform geometry documents.
 */
export function applyModelProtection(
  ctx: Pick<Context, 'on' | 'effect' | 'systemPrompt' | 'tools'>,
  maxBytes: number,
  files: GeometryFilePolicy = geometryFilePolicy(),
  audit?: (event: ModelDataAuditEvent) => void,
): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new HarnessError('Set iax-views.maxModelContextBytes to a positive integer.', 'IAX_MODEL_CONTEXT_CONFIG_INVALID')
  }
  const sessions = new Set<string>()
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
  ctx.on('agent/disposed', ({ agent }) => { sessions.delete(agent.id) })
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
      throw new HarnessError('Use the local workspace for geometry files and attachments.', 'IAX_MODEL_DATA_BLOCKED')
    return { ...decision, messages }
  }, { prepend: true })
  applyModelDataPolicy(ctx, {
    name: 'strict',
    code: 'IAX_MODEL_DATA_BLOCKED',
    admitRequest(options) {
      if (!isAgentLoopRequest(options)) return 'Use a protected IAX Session for model requests.'
      if (options.sessionId === undefined || !sessions.has(options.sessionId)) return MISSING_MODEL_HISTORY
      if (!requestAllowed(options, maxBytes)) {
        return 'The request contains unsupported data or exceeds the IAX model context budget. Use the local workspace or start a shorter Session.'
      }
      return undefined
    },
    admitTool(exec) {
      if (exec.agent === undefined || ALLOWED.has(exec.name)) return undefined
      return {
        reason: TOOL_DENIED,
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
