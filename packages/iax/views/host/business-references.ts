/** Workspace business references distilled from explicitly captured editor observations. */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { WorkspaceFile } from './address.js'
import type { ViewState } from './events.js'
import type { OperationHistory } from './operation-history.ts'
import type { RawToolDefinition } from './tools.js'

const SCHEMA = 'iax.view-business-reference/1'
const ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/
const DIRECTORY = 'view-business-references'
const MAX_PENDING = 64
const MAX_RECORD_BYTES = 96 * 1024
const MAX_STATEMENTS = 12
const MAX_TEXT = 500
const RESULTS = 10
type ReferenceId = Branded<'IAXViewBusinessReferenceId'>

/** Tool invoked by a learning request to save the resulting reference. */
const SAVE_BUSINESS_REFERENCE = 'iax_view_save_business_reference'
const FIND_BUSINESS_REFERENCES = 'iax_view_find_business_references'
const LEARNING_PROMPT = [
  '请从这次视图操作示范提炼一份工作区业务参考草稿。先识别用户可能的业务意图，再归纳已观察到的步骤和有证据支持的候选规则。',
  '引用 observations.facts 中的数字 id。撤销、重做和失败应按实际结果描述。根据丢失、拒绝、截断、不同编辑实例和缺少的业务背景说明未知项。一次示范无法确定的条件请填入 unknowns，证据不足时 rules 留空。',
  '下面的 JSON 只包含操作类别、顺序和结果；省略 source 表示 wasm，省略 editor 表示单一编辑实例，省略 complete 表示选择集完整，省略 truncated 表示未截断。请根据这些摘要提出假设，并保留需要用户确认的细节。',
  `调用 ${SAVE_BUSINESS_REFERENCE} 一次，用 JSON 的 id 作为 capture_id。工具成功后说明保存位置、推断的意图和需用户核实的问题。若工具失败，请说明具体原因。`,
  '',
].join('\n\n')
export const VIEW_LEARNING_SOURCE = 'iax-view-learning'

interface Capture {
  id: ReferenceId
  capturedAt: string
  domain: string
  document: string
  reportedDrops: number
  rejected: number
  observations: ReturnType<OperationHistory['snapshot']>
}

interface Statement {
  text: string
  evidence: number[]
}

interface Analysis {
  title: string
  intent: Statement
  steps: Statement[]
  rules: Statement[]
  unknowns: string[]
}

interface PendingCapture {
  sessionId: string
  workspace: string
  capture: Capture
  visibleIds: ReadonlySet<number>
}

const OPERATIONS = ['erase', 'set-layer', 'move', 'copy', 'rotate', 'scale', 'undo', 'redo'] as const
const SAFE_OPERATIONS = new Set<string>(OPERATIONS)
const OPERATION_KINDS = new Set(['selection.changed', 'edit.committed', 'edit.undone', 'edit.redone', 'edit.failed', 'document.saved'])

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Check the logged model-facing projection before replaying it to a provider.
 * @param text - A protected learning message from the Session.
 * @returns Whether the message contains only the static instructions and permitted evidence fields.
 */
export function isViewLearningPrompt(text: string): boolean {
  if (!text.startsWith(LEARNING_PROMPT) || Buffer.byteLength(text) > 8 * 1024) return false
  try {
    const capture = record(JSON.parse(text.slice(LEARNING_PROMPT.length)), 'capture')
    if (Object.keys(capture).length !== 4 || typeof capture.id !== 'string' || !ID.test(capture.id)
      || !isCount(capture.reportedDrops) || !isCount(capture.rejected)) return false
    const observations = record(capture.observations, 'observations')
    if (Object.keys(observations).length !== 2 || !isCount(observations.omitted)
      || !Array.isArray(observations.facts) || observations.facts.length === 0 || observations.facts.length > 30) return false
    return observations.facts.every((entry) => {
      const fact = record(entry, 'fact')
      return isCount(fact.id) && (fact.source === undefined || fact.source === 'wasm' || fact.source === 'native')
        && typeof fact.kind === 'string' && OPERATION_KINDS.has(fact.kind)
        && Object.entries(fact).every(([key, value]) => {
          switch (key) {
            case 'id': case 'source': case 'kind': return true
            case 'editor': case 'selected': return isCount(value)
            case 'complete': case 'truncated': return typeof value === 'boolean'
            case 'operation': return typeof value === 'string' && SAFE_OPERATIONS.has(value)
            default: return false
          }
        })
    })
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof HarnessError) return false
    throw error
  }
}

const textSchema = { type: 'string', minLength: 1, maxLength: MAX_TEXT }
const output: RawToolDefinition['output'] = {
  schema: { type: 'object' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

function invalid(message: string): never {
  throw new HarnessError(message, 'IAX_VIEW_REFERENCE_INVALID')
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(`${field} must be an object.`)
  return value as Record<string, unknown>
}

function shortText(value: unknown, field: string, limit = MAX_TEXT): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > limit)
    invalid(`${field} must contain 1 to ${limit} characters.`)
  return value.trim()
}

function referenceId(value: unknown, field: string): ReferenceId {
  const id = shortText(value, field, 36)
  if (!ID.test(id)) invalid(`${field} must be a valid business reference ID.`)
  return brandString<ReferenceId>(id)
}

function items(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value) || value.length > MAX_STATEMENTS)
    invalid(`${field} must be an array of at most ${MAX_STATEMENTS} items.`)
  return value
}

function analysisFrom(value: unknown, ids: ReadonlySet<number>): Analysis {
  const fields = record(value, 'analysis')
  const statement = (value: unknown, field: string): Statement => {
    const entry = record(value, field)
    const evidence = items(entry.evidence, `${field}.evidence`).map((id) => {
      if (typeof id !== 'number' || !ids.has(id)) invalid(`${field} cites an observation outside this capture.`)
      return id
    })
    if (evidence.length === 0) invalid(`${field} must cite at least one observation.`)
    return { text: shortText(entry.text, `${field}.text`), evidence: [...new Set(evidence)] }
  }
  const steps = items(fields.steps, 'steps').map(value => statement(value, 'steps'))
  if (steps.length === 0) invalid('Include at least one observed step.')
  return {
    title: shortText(fields.title, 'title', 120),
    intent: statement(fields.intent, 'intent'),
    steps,
    rules: items(fields.rules, 'rules').map(value => statement(value, 'rules')),
    unknowns: items(fields.unknowns, 'unknowns').map(value => shortText(value, 'unknowns')),
  }
}

function errno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

/**
 * Whether a workspace holds at least one valid saved draft.
 * @param workspace - Workspace directory.
 * @returns True when a readable draft file exists in the reference directory.
 */
export async function workspaceHasReferences(workspace: string): Promise<boolean> {
  try {
    const directory = await directoryFor(workspace, false)
    for await (const entry of await fs.opendir(directory)) {
      if (entry.name.endsWith('.json') && ID.test(entry.name.slice(0, -5))) return true
    }
  } catch (error) {
    if (error instanceof HarnessError || errno(error, 'ENOENT') || errno(error, 'ENOTDIR')) return false
    throw error
  }
  return false
}

async function directoryFor(workspace: string, create: boolean): Promise<string> {
  let directory = await fs.realpath(workspace)
  for (const name of ['.iax', DIRECTORY]) {
    directory = join(directory, name)
    if (create) await fs.mkdir(directory).catch((error) => {
      if (!errno(error, 'EEXIST')) throw error
    })
    const info = await fs.lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) invalid('The business reference directory must be inside the workspace.')
  }
  return directory
}

async function readReference(directory: string, id: ReferenceId) {
  const path = join(directory, `${id}.json`)
  const named = await fs.lstat(path)
  if (!named.isFile() || named.size > MAX_RECORD_BYTES) invalid('The business reference is not a bounded regular file.')
  const handle = await fs.open(path, 'r')
  try {
    const opened = await handle.stat()
    if (opened.dev !== named.dev || opened.ino !== named.ino) invalid('The business reference changed while opening.')
    const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    if (size > MAX_RECORD_BYTES) invalid('The business reference exceeds its size limit.')
    let decoded: unknown
    try {
      decoded = JSON.parse(buffer.toString('utf8', 0, size))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      invalid('The business reference contains invalid JSON.')
    }
    const saved = record(decoded, 'business reference')
    if (saved.schema !== SCHEMA || saved.id !== id || saved.status !== 'draft') invalid('Unsupported business reference.')
    const observations = record(saved.observations, 'observations')
    if (!Array.isArray(observations.facts)) invalid('The business reference has no observations.')
    const ids = new Set<number>()
    const operations = new Set<string>()
    for (const fact of observations.facts) {
      const item = record(fact, 'observation')
      if (typeof item.id !== 'number' || !Number.isSafeInteger(item.id)) invalid('Malformed observation ID.')
      ids.add(item.id)
      if (item.kind === 'edit.undone') operations.add('undo')
      if (item.kind === 'edit.redone') operations.add('redo')
      if (item.edit !== null && typeof item.edit === 'object' && 'operation' in item.edit
        && typeof item.edit.operation === 'string' && SAFE_OPERATIONS.has(item.edit.operation)) operations.add(item.edit.operation)
    }
    const analysis = analysisFrom(saved.analysis, ids)
    return {
      operations,
      reference: {
        id, schema: SCHEMA, status: saved.status,
        domain: shortText(saved.domain, 'domain'),
        document: shortText(saved.document, 'document', 4096),
        capturedAt: shortText(saved.capturedAt, 'capturedAt'),
        analysis, observations,
        reportedDrops: saved.reportedDrops, rejected: saved.rejected,
      },
    }
  } finally {
    await handle.close()
  }
}

async function publish(workspace: string, pending: PendingCapture, analysis: Analysis, signal: AbortSignal) {
  const { id } = pending.capture
  const directory = await directoryFor(workspace, true)
  const path = join(directory, `${id}.json`)
  const content = JSON.stringify({ schema: SCHEMA, status: 'draft', sessionId: pending.sessionId, ...pending.capture, analysis }, null, 2) + '\n'
  if (Buffer.byteLength(content) > MAX_RECORD_BYTES) invalid('The business reference is too large.')
  const temporary = join(directory, `.${randomUUID()}.tmp`)
  signal.throwIfAborted()
  const handle = await fs.open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    signal.throwIfAborted()
    try {
      await fs.link(temporary, path)
    } catch (error) {
      if (!errno(error, 'EEXIST')) throw error
      const { reference: existing } = await readReference(directory, id)
      if (JSON.stringify(existing.analysis) !== JSON.stringify(analysis))
        invalid('This demonstration already has a saved business reference.')
    }
  } finally {
    await fs.unlink(temporary).catch((error) => {
      process.stderr.write(`[iax-views] Could not remove a temporary business reference: ${String(error)}\n`)
    })
  }
  return { id, status: 'draft', path: `.iax/${DIRECTORY}/${id}.json` }
}

/** Owns pending demonstrations and exposes the save and lookup tools. */
export class ViewBusinessReferences {
  private readonly pending = new Map<ReferenceId, PendingCapture>()

  /**
   * Capture the current evidence before waking the Session.
   * @param state - Document bound to the learning request.
   * @param domain - Registered view domain.
   * @param file - Canonical workspace and workspace-relative document path.
   * @returns The learning request and capture ID, or null when the editor has reported no operations.
   */
  capture(
    state: ViewState, domain: string, file: Pick<WorkspaceFile, 'realRoot' | 'path'>,
  ): { id: ReferenceId; prompt: string } | null {
    const observations = state.operations.snapshot()
    if (observations.facts.length === 0) return null
    const capture = {
      id: brandString<ReferenceId>(randomUUID()), capturedAt: new Date().toISOString(), domain,
      document: relative(file.realRoot, file.path).split(sep).join('/'),
      observations, reportedDrops: state.gaps?.droppedFacts ?? 0,
      rejected: state.operations.rejected,
    }
    if (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next()
      if (!oldest.done) this.pending.delete(oldest.value)
    }
    const recent = observations.facts.slice(-30)
    const editors = new Map<string, number>()
    const singleEditor = new Set(recent.map(fact => fact.instance)).size <= 1
    const facts = recent.map((fact) => {
      const editor = editors.get(fact.instance) ?? editors.size + 1
      editors.set(fact.instance, editor)
      const truncated = fact.selection?.truncated === true || fact.edit?.truncated === true
      return {
        id: fact.id, kind: fact.kind, ...(fact.source === 'wasm' ? {} : { source: fact.source }),
        ...(singleEditor ? {} : { editor }),
        ...(fact.edit !== undefined && SAFE_OPERATIONS.has(fact.edit.operation) ? { operation: fact.edit.operation } : {}),
        ...(fact.selection === undefined ? {} : {
          selected: fact.selection.count,
          ...(fact.selection.complete ? {} : { complete: false }),
        }),
        ...(truncated ? { truncated: true } : {}),
      }
    })
    this.pending.set(capture.id, {
      sessionId: state.sessionId, capture, workspace: file.realRoot,
      visibleIds: new Set(facts.map(fact => fact.id)),
    })
    const prompt = LEARNING_PROMPT + JSON.stringify({
      id: capture.id, reportedDrops: capture.reportedDrops, rejected: capture.rejected,
      observations: { facts, omitted: observations.omitted + observations.facts.length - facts.length },
    })
    return { id: capture.id, prompt }
  }

  /**
   * Discard a capture whose Session could not accept the learning request.
   * @param id - Capture ID.
   */
  discard(id: ReferenceId): void {
    this.pending.delete(id)
  }

  /**
   * Build the tool that saves a demonstration draft.
   * @param workspaceOf - Resolve the calling Session's workspace.
   * @returns The save definition.
   */
  saveTool(workspaceOf: (sessionId: string) => string | undefined): RawToolDefinition {
    return {
      name: SAVE_BUSINESS_REFERENCE,
      description:
        'Save a draft business reference from the view demonstration: capture_id (JSON id), title, intent {text, evidence}, ' +
        'steps [{text, evidence}] (min 1), rules [{text, evidence}], unknowns [text]. evidence cites observation IDs; ' +
        'rules may be empty.',
      parameters: {
        type: 'object',
        properties: {
          capture_id: { type: 'string' },
          title: { type: 'string' },
          intent: { type: 'object' },
          steps: { type: 'array', items: { type: 'object' } },
          rules: { type: 'array', items: { type: 'object' } },
          unknowns: { type: 'array', items: { type: 'string' } },
        },
        required: ['capture_id', 'title', 'intent', 'steps', 'rules', 'unknowns'],
        additionalProperties: false,
      },
      output,
      execute: async (args, exec) => {
        const fields = record(args, 'arguments')
        const id = referenceId(fields.capture_id, 'capture_id')
        const pending = this.pending.get(id)
        if (pending === undefined || pending.sessionId !== exec.agent?.id)
          invalid('No matching demonstration is available in this Session. Collect recent view operations again.')
        const workspace = workspaceOf(pending.sessionId)
        const analysis = analysisFrom(fields, pending.visibleIds)
        try {
          if (workspace === undefined || await fs.realpath(workspace) !== pending.workspace)
            invalid('The Session workspace no longer matches the captured demonstration.')
          return await publish(pending.workspace, pending, analysis, exec.signal)
        } catch (error) {
          if (error instanceof HarnessError || exec.signal.aborted) throw error
          throw new HarnessError('The business reference could not be saved in the workspace.', 'IAX_VIEW_REFERENCE_SAVE_FAILED', { cause: error })
        }
      },
    }
  }

  /**
   * Build the tool that looks up workspace drafts.
   * @param workspaceOf - Resolve the calling Session's workspace.
   * @param protectedMode - Expose only matching IDs when a model searches local drafts.
   * @returns The lookup definition.
   */
  findTool(workspaceOf: (sessionId: string) => string | undefined, protectedMode: boolean): RawToolDefinition {
    return {
      name: FIND_BUSINESS_REFERENCES,
      description: protectedMode
        ? 'Find local draft IDs by operation (omit for recent) or check one ID. Ask the user to confirm rules from the draft.'
        : 'Find draft references learned from view demonstrations in the current workspace. Search when handling a similar task, then read relevant observations by ID. Treat the saved hypotheses as guidance to verify against current requirements.',
      parameters: {
        type: 'object',
        properties: protectedMode ? {
          operation: { type: 'string', enum: [...OPERATIONS] },
          id: { type: 'string' },
        } : {
          query: { ...textSchema, maxLength: 120, description: 'Words to match in the title, intent, steps, rules, or document. Omit to list recent references.' },
          id: { type: 'string', description: 'Read one complete reference and its evidence by ID.' },
        },
        additionalProperties: false,
      },
      output,
      execute: async (args, exec) => {
        const fields = record(args, 'arguments')
        const id = fields.id === undefined ? undefined : referenceId(fields.id, 'id')
        if (Object.keys(fields).some(key => key !== 'id' && key !== (protectedMode ? 'operation' : 'query')))
          invalid('Supply only the lookup fields listed by the tool.')
        const operation = fields.operation === undefined ? undefined : shortText(fields.operation, 'operation', 48)
        if (operation !== undefined && !SAFE_OPERATIONS.has(operation)) invalid('Use an observed operation listed by the lookup tool.')
        const query = fields.query === undefined ? undefined : shortText(fields.query, 'query', 120)
        if (id !== undefined && (query !== undefined || operation !== undefined)) invalid('Supply a reference ID or a search filter.')
        const workspace = exec.agent?.id === undefined ? undefined : workspaceOf(exec.agent.id)
        if (workspace === undefined) invalid('Open a Session in the workspace holding the business references.')
        try {
          const directory = await directoryFor(workspace, false)
          exec.signal.throwIfAborted()
          if (id !== undefined) {
            const { reference } = await readReference(directory, id)
            return protectedMode ? { id, found: true } : reference
          }
          const terms = query?.toLowerCase().split(/\s+/u) ?? []
          const matches: { id: string; title: string; domain: string; document: string; capturedAt: string }[] = []
          let skipped = 0
          for await (const entry of await fs.opendir(directory)) {
            exec.signal.throwIfAborted()
            const id = entry.name.slice(0, -5)
            if (!entry.name.endsWith('.json') || !ID.test(id)) continue
            try {
              const { reference: item, operations } = await readReference(directory, brandString<ReferenceId>(id))
              if (operation !== undefined && !operations.has(operation)) continue
              if (terms.length > 0) {
                const text = JSON.stringify([item.document, item.analysis]).toLowerCase()
                if (!terms.every(term => text.includes(term))) continue
              }
              matches.push({ id, title: item.analysis.title, domain: item.domain, document: item.document, capturedAt: item.capturedAt })
              matches.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt) || a.id.localeCompare(b.id))
              if (matches.length > RESULTS) matches.pop()
            } catch (error) {
              if (!(error instanceof HarnessError) && !errno(error, 'ENOENT')) throw error
              skipped += 1
            }
          }
          return protectedMode ? { matches: matches.map(match => match.id) } : { matches, skipped }
        } catch (error) {
          if (errno(error, 'ENOENT')) {
            if (id !== undefined) return { id, found: false }
            return protectedMode ? { matches: [] } : { matches: [], skipped: 0 }
          }
          if (error instanceof HarnessError || exec.signal.aborted) throw error
          throw new HarnessError('Could not read workspace business references.', 'IAX_VIEW_REFERENCE_READ_FAILED', { cause: error })
        }
      },
    }
  }

  /**
   * Build the tools for the shared view Host.
   * @param workspaceOf - Resolve the calling Session's workspace.
   * @param protectedMode - Expose only matching IDs when a model searches local drafts.
   * @returns The shared save and lookup definitions.
   */
  tools(workspaceOf: (sessionId: string) => string | undefined, protectedMode: boolean): RawToolDefinition[] {
    return [this.saveTool(workspaceOf), this.findTool(workspaceOf, protectedMode)]
  }
}
