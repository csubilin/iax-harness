import { callBridge, type BridgeOptions } from './python.js'
import { realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { randomUUID } from 'node:crypto'

/** What the plugin's patch row may configure. */
export interface BridgePluginConfig extends BridgeOptions {
  /** A bridge call's default deadline, in seconds. */
  timeoutSeconds?: number
  /** Keep the legacy domain-prefixed analysis entries registered beside the shared IAX tools. */
  legacyTools?: boolean
  /**
   * Where the user's workspace is, if the deployment knows.
   *
   * The bridge has no way to find it: a Harness session has a working directory
   * and a plugin does not, so the profile's row is the only place this can be
   * said once.  Every tool that takes a `workspace` argument falls back to it,
   * and with neither the workspace-rooted half of the workflow catalog is simply
   * absent -- which is why it is a setting and not a guess.
   */
  workspace?: string
}

/**
 * What `execute` is handed besides the arguments.
 *
 * `agent` is the Session the call belongs to, and it is the reason this plugin
 * does not need a configured workspace: the Harness has a `workingDirectory`
 * service that answers, per session, which directory that session is working in.
 * The host half passes a probe onto it -- see `host/index.ts`.
 */
export interface ToolExec {
  signal: AbortSignal
  agent?: unknown
}

/** Asks the Harness which directory the calling session is working in. */
export type WorkspaceProbe = (exec: ToolExec) => Promise<string | undefined>

/**
 * The workspace a call is about: the one it named, else the SESSION's, else the
 * one the deployment configured.
 *
 * The session's directory is asked for rather than assumed, and it beats the
 * configured one because a profile is deployment-wide while a session's
 * workspace is the actual one -- a host with several workspaces open would
 * otherwise write a user's workflows into whichever one the profile named.
 *
 * NOT the process's working directory: that is wherever a server happened to be
 * started, and pointing a tool that WRITES at it would put a user's workflows
 * somewhere nobody chose.  A session's directory is a fact the Harness tracks
 * and validates; a server's cwd is an accident.
 */
async function workspaceOf(
  args: unknown,
  config: BridgePluginConfig,
  probe: WorkspaceProbe | undefined,
  exec: ToolExec,
): Promise<string | undefined> {
  const named = optionalString(args, 'workspace')
  if (named !== undefined && named.trim() === '') throw new Error('"workspace" must name a directory')
  const session = await probe?.(exec)
  const anchor = session ?? config.workspace
  if (named === undefined) return anchor
  if (anchor === undefined) {
    if (config.allowUnsafeExecution === true) return named
    throw new Error('A named workspace needs a validated session directory or configured workspace root')
  }
  const root = realpathSync(anchor)
  const target = realpathSync(named)
  const inside = relative(root, target)
  if (inside === '..' || inside.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(inside)) {
    throw new Error('The named workspace is outside this session or deployment workspace')
  }
  return target
}

function workspaceArgument(arguments_: string[], workspace: string | undefined): void {
  if (workspace) arguments_.push('--workspace', workspace)
}

// --------------------------------------------------------------- the vocabulary
//
// Structural, and only what this plugin emits: a text block and the two cards
// the harness renders.  The `terminal` card is the one `tool-bash` uses, so a
// program's output lands where a reader already knows to look for output.

interface TextBlock {
  type: 'text'
  text: string
}

type RenderIntent =
  | { card: 'terminal'; title: string; description?: string; cwd?: string }
  | { card: 'generic'; title: string; kind?: string; rawInput?: unknown; content?: TextBlock[] }

type ResultIntent =
  | { card: 'terminal'; title?: string; output?: string; exitCode?: number; signal?: string }
  | { card: 'generic'; content?: TextBlock[] }

export interface RawToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => TextBlock[]
  }
  presentCall?: (args: unknown) => RenderIntent | undefined
  presentResult?: (args: unknown, result: { value?: unknown; content?: unknown[] }) => ResultIntent | undefined
  execute: (args: unknown, exec: ToolExec) => Promise<unknown>
}

/**
 * A tool's VALUE, which is what `execute` returns and `render` turns into text.
 *
 * NOT `{ content, isError }`.  That is MCP's result envelope, and returning one
 * from `execute` is what produced `Error: content.some is not a function` in the
 * harness -- the loader saw an object carrying a `content` member, took it for
 * the envelope, and called an array method on what was inside.  The contract
 * here is Import's: `execute` returns whatever the tool computed, `render`
 * describes it, and a failure that the caller has to read is either part of the
 * value or a thrown Error.
 */
type ToolValue = Record<string, unknown>

const objectSchema = { type: 'object', additionalProperties: true } as const

interface GeometryJobResult {
  status: 'complete' | 'findings' | 'partial' | 'needs_input' | 'failed' | 'unavailable'
  run_id?: string
  issues?: string[]
  surface_change?: 'within_limits' | 'cut_exceeds_limit' | 'fill_exceeds_limit' | 'both_exceed_limits' | 'insufficient_coverage'
  collision_check?: 'no_issues' | 'issues_found' | 'undetermined'
  clearance_check?: 'meets_clearance' | 'conflict' | 'critical' | 'undetermined'
  resource_check?: 'meets_minimum_tonnage' | 'below_minimum_tonnage'
  spatial_findings?: SpatialFinding[]
}

interface SpatialFinding {
  category: string
  evidence_ref: string
}

interface SpatialRun {
  workspace: string
  status: 'complete' | 'findings' | 'partial'
  findings: SpatialFinding[]
}

/** Prepared operations accepted by the local command and model tool. */
export const GEOMETRY_JOB_OPERATIONS = [
  'contour-reconstruction', 'mesh-check', 'surface-change-check', 'spatial-collision-check', 'spatial-clearance-check',
  'regional-resource-check',
] as const
type GeometryJobOperation = typeof GEOMETRY_JOB_OPERATIONS[number]
const geometryJobOperations = new Set<unknown>(GEOMETRY_JOB_OPERATIONS)
const MESH_ISSUES = new Set(['inspection_failed', 'non_manifold', 'empty_mesh', 'degenerate_triangles'])
const COLLISION_CATEGORIES = new Set([
  'coincident', 'contains', 'edge_contact', 'face_contact', 'near', 'penetration', 'point_contact', 'undetermined',
])
const CLEARANCE_CATEGORIES = new Set(['conflict_interval', 'possible_interval'])
const SPATIAL_FINDINGS = 'spatial-findings'
const SPATIAL_HISTORY_LIMIT = 8
const RUN_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u
const EVIDENCE_ID = /^[\da-f]{32}$/u

/**
 * Check an operation selected by a caller against the prepared job names.
 * @param value - Requested operation.
 * @returns Whether the operation is supported.
 */
export function isGeometryJobOperation(value: unknown): value is GeometryJobOperation {
  return geometryJobOperations.has(value)
}

function surfaceChangeDecision(status: string, value: unknown): GeometryJobResult['surface_change'] {
  if (status === 'complete' && value === 'within_limits') return value
  if (status === 'partial' && value === 'insufficient_coverage') return value
  if (status === 'findings' && (value === 'cut_exceeds_limit' || value === 'fill_exceeds_limit' || value === 'both_exceed_limits')) return value
  return undefined
}

function collisionDecision(status: string, value: unknown): GeometryJobResult['collision_check'] {
  if (status === 'complete' && value === 'no_issues') return value
  if (status === 'findings' && value === 'issues_found') return value
  if (status === 'partial' && value === 'undetermined') return value
  return undefined
}

function clearanceDecision(status: string, value: unknown): GeometryJobResult['clearance_check'] {
  if (status === 'complete' && value === 'meets_clearance') return value
  if (status === 'findings' && (value === 'critical' || value === 'conflict')) return value
  if (status === 'partial' && value === 'undetermined') return value
  return undefined
}

function spatialFindings(value: unknown, categories: ReadonlySet<string>): SpatialFinding[] | undefined {
  if (!Array.isArray(value) || value.length > categories.size) return undefined
  const findings: SpatialFinding[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    const report = asRecord(entry)
    const category = report?.category
    const evidence = report?.evidence_ref
    if (typeof category !== 'string' || !categories.has(category) || seen.has(category)
      || typeof evidence !== 'string' || !EVIDENCE_ID.test(evidence)) return undefined
    seen.add(category)
    findings.push({ category, evidence_ref: evidence })
  }
  return findings
}

/**
 * One local job runner for model calls and direct user commands.
 * @param config - Bridge deployment configuration.
 * @param probe - Resolve the invoking Session's workspace.
 * @param protectedModel - Whether workspace access must be bound to the calling Session.
 * @returns A runner that returns the status, opaque run ID and approved findings.
 */
export function createGeometryJobRunner(config: BridgePluginConfig, probe: WorkspaceProbe, protectedModel?: () => boolean) {
  const spatialRuns = new WeakMap<object, Map<string, SpatialRun>>()
  return async (operation: unknown, exec: ToolExec, priorRunId?: unknown): Promise<GeometryJobResult> => {
    if (operation !== SPATIAL_FINDINGS && (!isGeometryJobOperation(operation) || priorRunId !== undefined)) {
      return { status: 'needs_input' }
    }
    try {
      const workspace = (await probe(exec)) ?? (protectedModel?.() === true ? undefined : config.workspace)
      if (workspace === undefined) return { status: 'unavailable' }
      exec.signal.throwIfAborted()
      const owner = exec.agent !== null && typeof exec.agent === 'object' ? exec.agent : undefined
      if (operation === SPATIAL_FINDINGS) {
        if (typeof priorRunId !== 'string' || !RUN_ID.test(priorRunId) || owner === undefined) return { status: 'needs_input' }
        const run = spatialRuns.get(owner)?.get(priorRunId)
        if (run === undefined || run.workspace !== realpathSync(workspace)) return { status: 'unavailable' }
        return { status: run.status, run_id: priorRunId, spatial_findings: run.findings }
      }
      const collision = operation === 'spatial-collision-check'
      const spatialWorkspace = collision || operation === 'spatial-clearance-check' ? realpathSync(workspace) : undefined
      const runId = randomUUID()
      const { providers: _providers, userImplementations: _implementations, ...localConfig } = config
      const result = await callBridge('geometry-job', [
        '--operation', operation, '--workspace', spatialWorkspace ?? workspace, '--run-id', runId,
      ], {
        ...localConfig, allowUnsafeExecution: false, signal: exec.signal,
        timeoutMs: (config.timeoutSeconds ?? 3600) * 1000,
      })
      exec.signal.throwIfAborted()
      const status = result.value?.status
      if (status === 'complete' || status === 'findings' || status === 'partial' || status === 'needs_input' || status === 'failed') {
        if (spatialWorkspace !== undefined && status !== 'needs_input' && status !== 'failed') {
          const collisionCheck = collision ? collisionDecision(status, result.value?.collision_check) : undefined
          const clearanceCheck = collision ? undefined : clearanceDecision(status, result.value?.clearance_check)
          const findings = spatialFindings(result.value?.spatial_findings, collision ? COLLISION_CATEGORIES : CLEARANCE_CATEGORIES)
          if ((collisionCheck === undefined && clearanceCheck === undefined) || findings === undefined) return { status: 'unavailable' }
          if ((status === 'complete' && findings.length !== 0) || (status === 'findings' && findings.length === 0)) {
            return { status: 'unavailable' }
          }
          if (owner !== undefined) {
            const runs = spatialRuns.get(owner) ?? new Map<string, SpatialRun>()
            runs.set(runId, { workspace: spatialWorkspace, status, findings })
            if (runs.size > SPATIAL_HISTORY_LIMIT) {
              const oldest = runs.keys().next()
              if (!oldest.done) runs.delete(oldest.value)
            }
            spatialRuns.set(owner, runs)
          }
          return {
            status, run_id: runId,
            ...(collisionCheck === undefined ? { clearance_check: clearanceCheck } : { collision_check: collisionCheck }),
          }
        }
        if (operation === 'surface-change-check' && status !== 'needs_input' && status !== 'failed') {
          const decision = surfaceChangeDecision(status, result.value?.surface_change)
          if (decision === undefined) return { status: 'unavailable' }
          return { status, run_id: runId, surface_change: decision }
        }
        if (operation === 'regional-resource-check' && status !== 'needs_input' && status !== 'failed') {
          const decision = result.value?.resource_check
          if ((status === 'complete' && decision === 'meets_minimum_tonnage')
              || (status === 'findings' && decision === 'below_minimum_tonnage')) {
            return { status, run_id: runId, resource_check: decision }
          }
          return { status: 'unavailable' }
        }
        const rawIssues = result.value?.issues
        const issues = operation === 'mesh-check' && Array.isArray(rawIssues)
          ? rawIssues.filter((issue): issue is string => typeof issue === 'string' && MESH_ISSUES.has(issue))
          : []
        return { status, run_id: runId, ...(issues.length === 0 ? {} : { issues: [...new Set(issues)] }) }
      }
      return { status: 'unavailable' }
    } catch (error) {
      if (exec.signal.aborted) throw error
      return { status: 'unavailable' }
    }
  }
}

/**
 * Declare the model-facing local geometry tool.
 * @param runJob - The calling plugin's local job runner.
 * @returns The definition registered as `iax_geometry_run`.
 */
export function geometryJobTool(runJob: ReturnType<typeof createGeometryJobRunner>): RawToolDefinition {
  return {
    name: 'iax_geometry_run',
    description: 'Run a prepared local mesh or contour job, check cut and fill using the prepared surface method, check spatial collisions or continuous clearance, or compare regional or remaining resource tonnage with the locally approved minimum at a prepared grade cutoff. Use spatial-findings with the spatial check run_id to retrieve issue categories and local evidence references. If input is needed, ask the user to prepare the local job.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        operation: { type: 'string', enum: [...GEOMETRY_JOB_OPERATIONS, SPATIAL_FINDINGS] },
        run_id: { type: 'string', description: 'Run reference required for spatial-findings only.' },
      },
      required: ['operation'],
    },
    output: { schema: objectSchema, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const request = asRecord(args)
      if (request === undefined || Object.keys(request).some(key => key !== 'operation' && key !== 'run_id')) {
        return { status: 'needs_input' }
      }
      return runJob(request.operation, exec, request.run_id)
    },
  }
}

/** The one renderer every tool in this plugin uses: the value, as JSON. */
function renderValue(_args: unknown, value: unknown): TextBlock[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/** Compact renderer for protected results, whose byte limits count this exact text. */
function renderCompact(_args: unknown, value: unknown): TextBlock[] {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

// ------------------------------------------------------------------ validation
//
// What the schema cannot express.  A JSON Schema says `string`; it does not say
// "non-empty", and an empty id would reach the catalog and come back as a
// not-found that blames the catalog.

function requireString(args: unknown, name: string): string {
  const value = (args as Record<string, unknown> | null)?.[name]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`"${name}" is required and must be a non-empty string`)
  }
  return value
}

function optionalString(args: unknown, name: string): string | undefined {
  const value = (args as Record<string, unknown> | null)?.[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`"${name}" must be a string`)
  return value
}

function optionalNumber(args: unknown, name: string): number | undefined {
  const value = (args as Record<string, unknown> | null)?.[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`"${name}" must be a finite number`)
  }
  return value
}

/**
 * The bridge's answer, or a thrown Error when there is none.
 *
 * THROWING IS THE FAILURE PATH, and the split it draws is deliberate.  A
 * non-zero bridge exit means the bridge could not answer at all -- no library,
 * no such algorithm id, no such verb -- and a thrown Error is what the harness
 * shows the model as a tool error, message and all.  A workflow's refusal is the
 * other kind and does NOT come through here: it exits 0 with `{ok: false,
 * refused: "..."}` and is a value the model reads and corrects itself from.
 *
 * Zero exit with unparseable stdout is neither, and it is a defect in the bridge
 * rather than in the call, so it says so instead of reporting a JSON error.
 */
function fromBridge(outcome: Awaited<ReturnType<typeof callBridge>>, what: string): ToolValue {
  if (outcome.timedOut) {
    throw new Error(`${what} did not finish in time and was stopped.`)
  }
  // Named before the value check, because each of these leaves `value` undefined
  // for a reason that is not "the bridge said something unparseable" -- and that
  // was the message a caller used to get for both.
  if (outcome.aborted) {
    throw new Error(`${what} was cancelled.`)
  }
  if (outcome.oversized) {
    throw new Error(
      `${what} answered with more than 2 MiB, which is more than this tool carries back. ` +
        'Narrow it: iam_mine_describe pages features with offset and limit, and a workflow that ' +
        'reports per-object rows has one row per object.',
    )
  }
  if (outcome.value === undefined) {
    const detail = outcome.stderr.trim() || outcome.stdout.trim() || 'no output'
    if (outcome.exitCode === 0) {
      throw new Error(`${what} produced output that is not JSON: ${detail.slice(0, 400)}`)
    }
    throw new Error(`${what} failed (exit ${outcome.exitCode ?? 'none'}): ${detail}`)
  }
  return outcome.value
}

export const ALGORITHM_SEARCH = 'iam_algorithm_search'
export const ALGORITHM_DESCRIBE = 'iam_algorithm_describe'
export const ALGORITHM_RUN = 'iam_algorithm_run'
export const MINE_DESCRIBE = 'iam_mine_describe'
export const PROGRAM_RUN = 'iam_program_run'
export const WORKFLOW_LIST = 'iam_workflow_list'
export const WORKFLOW_RUN = 'iam_workflow_run'
export const WORKFLOW_FREEZE = 'iam_workflow_freeze'

/**
 * What the `workspace` parameter means, in one place.
 *
 * Written once because three tools take it and a fourth will: it is the
 * directory a user owns -- where their `.iam` files and their `.iax/` live --
 * and NOT where the harness happens to have been started.
 */
const WORKSPACE_DESCRIPTION =
  'The user\'s workspace directory: workflows are read from <workspace>/.iax/workflows and a ' +
  'program run is recorded under <workspace>/.iax/runs. Omit it and the session\'s own working ' +
  'directory is used, which is almost always what you want.'

/**
 * Where an algorithm's contract comes from, said where the model already is.
 *
 * WHY THIS IS TOOL TEXT AND NOT JUST A README. The declarations under
 * `IAX/IAM/Algorithms/Source/catalog/` are the build-time origin of these very
 * records, one field for one field, and the module's README says so in those
 * words -- "the declaration is the single source of truth".  A session can read
 * the repository, and one did: asked what Boolean operations exist, it listed
 * the source directory, found `BooleanCatalog.cpp` and read it, which returns
 * the same fields this tool had already been asked for, behind a build step.
 *
 * It is also the WRONG place, and not merely a redundant one.  Which declaration
 * files a build compiles IS the availability rule -- the Mining-backed ones are
 * listed separately in `CMakeLists.txt` -- so a reader of the C++ can find an
 * algorithm this session cannot call.  The catalog below is what this session
 * has; the source is what some build has.
 */
const WHERE_ALGORITHMS_LIVE =
  'WHERE ALGORITHMS LIVE. This catalog is the platform\'s whole algorithm surface, and it is where ' +
  'questions about it are answered: what operations exist, what an input is called, which backend ' +
  'runs it. The C++ declarations under `IAX/IAM/Algorithms/Source/catalog/` are what the build renders ' +
  'these records FROM, field for field, so reading or grepping them returns what this tool already ' +
  'returns -- and can mislead, because which of those files a build compiles is the availability ' +
  'rule, so the source can name an algorithm this session cannot call. Do not read the repository ' +
  'to find out what the platform can do.'

const PROTECTED_SEARCH_ENTRIES = 5
export const PROTECTED_SEARCH_BYTES = 1536
export const PROTECTED_DESCRIBE_BYTES = 3072
export const PROTECTED_RUN_BYTES = 2048

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return
  return value as Record<string, unknown>
}

function cutText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text) <= maxBytes) return { text, truncated: false }
  const budget = Math.max(0, maxBytes - 3)
  let low = 0
  let high = text.length
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (Buffer.byteLength(text.slice(0, middle)) <= budget) low = middle
    else high = middle - 1
  }
  return { text: `${text.slice(0, low)}…`, truncated: true }
}

function clipText(value: unknown, maxBytes: number): string {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return cutText(text, maxBytes).text
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value))
}

function protectedSearchResult(raw: ToolValue): ToolValue {
  if (Array.isArray(raw.operations)) {
    return {
      operation_count: typeof raw.operation_count === 'number' ? raw.operation_count : raw.operations.length,
      entry_count: typeof raw.entry_count === 'number' ? raw.entry_count : 0,
      hint: 'Provide query or operation.',
    }
  }
  const entries: { id: string; brief: string }[] = []
  for (const family of Array.isArray(raw.families) ? raw.families : []) {
    const group = asRecord(family)
    for (const item of group !== undefined && Array.isArray(group.entries) ? group.entries : []) {
      const entry = asRecord(item)
      if (entry === undefined || typeof entry.id !== 'string') continue
      entries.push({ id: clipText(entry.id, 100), brief: clipText(entry.brief ?? entry.title ?? '', 140) })
    }
  }
  const total = typeof raw.entry_count === 'number' ? raw.entry_count : entries.length
  let shown = entries.slice(0, PROTECTED_SEARCH_ENTRIES)
  let result: ToolValue = { total, entries: shown, ...(total > shown.length ? { more: total - shown.length } : {}) }
  while (jsonBytes(result) > PROTECTED_SEARCH_BYTES && shown.length > 1) {
    shown = shown.slice(0, -1)
    result = { total, entries: shown, ...(total > shown.length ? { more: total - shown.length } : {}) }
  }
  return result
}

function protectedCorpusContract(raw: unknown): ToolValue | undefined {
  const contract = asRecord(raw)
  if (contract === undefined || typeof contract.schema !== 'string') return undefined
  if (contract.projection === 'auto') return { schema: clipText(contract.schema, 80), projection: 'auto' }
  const projection = asRecord(contract.projection)
  if (projection === undefined) return undefined
  const copy: Record<string, unknown> = {}
  for (const key of ['summary', 'metrics', 'findings', 'warnings', 'artifacts'] as const) {
    const path = projection[key]
    if (typeof path === 'string') copy[key] = clipText(path, 120)
  }
  return { schema: clipText(contract.schema, 80), projection: copy }
}

/** Compact one corpus to fit a byte budget, dropping detail before failing. */
function compactCorpus(raw: Record<string, unknown>, limit: number): ToolValue | undefined {
  const source = asRecord(raw.source)
  if (typeof raw.schema !== 'string' || typeof raw.summary !== 'string' || source === undefined
    || typeof source.kind !== 'string' || typeof source.id !== 'string') return undefined
  const corpus: ToolValue = {
    schema: clipText(raw.schema, 80),
    source: {
      kind: clipText(source.kind, 20),
      id: clipText(source.id, 200),
      ...(typeof source.version === 'string' ? { version: clipText(source.version, 80) } : {}),
    },
    summary: clipText(raw.summary, 1200),
  }
  for (const key of ['metrics', 'findings', 'warnings', 'artifacts'] as const) {
    if (raw[key] !== undefined) corpus[key] = raw[key]
  }
  if (raw.truncated === true) corpus.truncated = true
  for (const key of ['artifacts', 'warnings', 'findings', 'metrics'] as const) {
    if (jsonBytes(corpus) <= limit) break
    delete corpus[key]
    corpus.truncated = true
  }
  while (jsonBytes(corpus) > limit && typeof corpus.summary === 'string' && corpus.summary.length > 80) {
    corpus.summary = clipText(corpus.summary, Math.max(80, Math.floor(corpus.summary.length / 2)))
    corpus.truncated = true
  }
  return jsonBytes(corpus) <= limit ? corpus : undefined
}

function protectedDescribeResult(raw: ToolValue): ToolValue {
  if (raw.ok === false) {
    return { ok: false, algorithm: clipText(raw.algorithm, 120), refused: clipText(raw.refused, 500) }
  }
  const entry = asRecord(raw.entry) ?? {}
  const rawInputs = Array.isArray(entry.inputs) ? entry.inputs : []
  const inputs = rawInputs.slice(0, 20).map((item) => {
    const input = asRecord(item)
    const out: Record<string, unknown> = {}
    if (input === undefined) return out
    if (typeof input.name === 'string') out.name = clipText(input.name, 80)
    if (typeof input.required === 'boolean') out.required = input.required
    for (const key of ['type', 'kind', 'unit'] as const) {
      if (typeof input[key] === 'string') out[key] = clipText(input[key], 60)
    }
    const prose = typeof input.description === 'string' ? input.description : typeof input.means === 'string' ? input.means : undefined
    if (prose !== undefined) out.description = clipText(prose, 140)
    if (Array.isArray(input.choices)) out.choices = input.choices.slice(0, 6).map(choice => clipText(choice, 60))
    return out
  })
  const base: Record<string, unknown> = {
    id: clipText(entry.id, 120),
    title: clipText(entry.title, 180),
    summary: clipText(entry.summary, 320),
  }
  if (typeof entry.result_schema === 'string') base.result_schema = clipText(entry.result_schema, 140)
  const corpus = protectedCorpusContract(raw.corpus)
  if (corpus !== undefined) base.corpus = corpus
  base.inputs = inputs
  let inputsTruncated = rawInputs.length > inputs.length
  const trim = (limit: number, max: number) => inputs.slice(0, max).map((input) => {
    const description = input.description
    const clipped = typeof description === 'string' ? cutText(description, limit) : undefined
    if (clipped?.truncated === true) inputsTruncated = true
    return { ...input, ...(clipped === undefined ? {} : { description: clipped.text }) }
  })
  for (const [limit, max] of [[140, 20], [80, 12], [40, 8]] as const) {
    base.inputs = trim(limit, max)
    if (jsonBytes(base) <= 1400) break
  }
  const doc = typeof entry.doc === 'string' ? entry.doc : ''
  let room = Math.max(0, PROTECTED_DESCRIBE_BYTES - jsonBytes(base) - 48)
  let cut = cutText(doc, room)
  let result: ToolValue = {
    ...base, doc: cut.text,
    ...(cut.truncated || inputsTruncated ? { truncated: true } : {}),
  }
  while (jsonBytes(result) > PROTECTED_DESCRIBE_BYTES && room > 0) {
    room = Math.max(0, room - Math.max(16, jsonBytes(result) - PROTECTED_DESCRIBE_BYTES))
    cut = cutText(doc, room)
    result = { ...base, doc: cut.text, ...(cut.truncated || inputsTruncated ? { truncated: true } : {}) }
  }
  if (jsonBytes(result) > PROTECTED_DESCRIBE_BYTES) {
    return { id: base.id, title: clipText(entry.title, 100), summary: clipText(entry.summary, 160), inputs: [], doc: '', truncated: true }
  }
  return result
}

function compactQuestion(item: unknown): Record<string, unknown> {
  const input = asRecord(item)
  if (input === undefined) return {}
  const out: Record<string, unknown> = {}
  if (typeof input.parameter === 'string') out.parameter = clipText(input.parameter, 80)
  for (const key of ['kind', 'means', 'reason'] as const) {
    if (typeof input[key] === 'string') out[key] = clipText(input[key], 160)
  }
  if (Array.isArray(input.choices)) {
    out.choices = input.choices.slice(0, 8).map(choice =>
      typeof choice === 'string' ? clipText(choice, 80)
        : typeof choice === 'number' || typeof choice === 'boolean' ? choice : null)
      .filter(choice => choice !== null)
  }
  if (typeof input.suggested === 'string') out.suggested = clipText(input.suggested, 80)
  else if (typeof input.suggested === 'number' || typeof input.suggested === 'boolean') out.suggested = input.suggested
  return out
}

function digestValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') return clipText(value, 160)
  if (Array.isArray(value)) return { length: value.length }
  if (typeof value === 'object' && value !== null) {
    if (depth >= 4) return '[object]'
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value).slice(0, 20)) {
      if (key.length === 0 || key.length > 80) continue
      out[clipText(key, 80)] = digestValue(item, depth + 1)
    }
    return out
  }
  return null
}

function boundRunResult(value: ToolValue): ToolValue {
  if (jsonBytes(value) <= PROTECTED_RUN_BYTES) return value
  const result = asRecord(value.result)
  const scalars: Record<string, unknown> = {}
  if (result !== undefined) {
    for (const [key, item] of Object.entries(result).slice(0, 16)) {
      if (typeof item === 'number' || typeof item === 'boolean') scalars[clipText(key, 60)] = item
      else if (typeof item === 'string') scalars[clipText(key, 60)] = clipText(item, 80)
      else {
        const recordItem = asRecord(item)
        if (recordItem !== undefined && Object.keys(recordItem).length === 1 && typeof recordItem.length === 'number') {
          scalars[clipText(key, 60)] = { length: recordItem.length }
        }
      }
    }
  }
  const reduced: ToolValue = { ...value, result: scalars, truncated: true }
  if (jsonBytes(reduced) <= PROTECTED_RUN_BYTES) return reduced
  return {
    ok: true,
    ...(typeof value.algorithm === 'string' ? { algorithm: clipText(value.algorithm, 80) } : {}),
    result: { truncated: true },
    truncated: true,
  }
}

function protectedRunResult(raw: ToolValue): ToolValue {
  const algorithm = typeof raw.algorithm === 'string' ? clipText(raw.algorithm, 100) : undefined
  if (raw.ok === false) {
    if (raw.needs_input === true) {
      const questions = (Array.isArray(raw.questions) ? raw.questions.slice(0, 10) : []).map(compactQuestion)
      let result: ToolValue = { ok: false, ...(algorithm === undefined ? {} : { algorithm }), needs_input: true, questions }
      while (jsonBytes(result) > PROTECTED_RUN_BYTES && questions.length > 0) {
        questions.pop()
        result = { ...result, questions }
      }
      return jsonBytes(result) <= PROTECTED_RUN_BYTES
        ? result
        : { ok: false, ...(algorithm === undefined ? {} : { algorithm }), needs_input: true, questions: [] }
    }
    return { ok: false, ...(algorithm === undefined ? {} : { algorithm }), refused: clipText(raw.refused, 600) }
  }
  const source = typeof raw.algorithm_source === 'string' ? clipText(raw.algorithm_source, 40) : undefined
  const base: ToolValue = {
    ok: true,
    ...(algorithm === undefined ? {} : { algorithm }),
    ...(source === undefined ? {} : { algorithm_source: source }),
  }
  const corpus = asRecord(raw.corpus)
  if (corpus !== undefined) {
    const compacted = compactCorpus(corpus, PROTECTED_RUN_BYTES - jsonBytes(base) - 32)
    if (compacted !== undefined) {
      return { ...base, corpus: compacted, ...(compacted.truncated === true ? { truncated: true } : {}) }
    }
  }
  return boundRunResult({ ...base, result: digestValue(raw.result) })
}

export function algorithmSearchTool(config: BridgePluginConfig, probe?: WorkspaceProbe, protectedModel?: () => boolean): RawToolDefinition {
  return {
    name: ALGORITHM_SEARCH,
    get description() {
      return protectedModel?.() === true
        ? 'Search the built-in IAM algorithm catalog. Every query word must match; returns short {id, brief} entries and a total. Omit query for operation counts.'
        : 'Search the IAM algorithm catalog and return SHORT entries grouped by operation family, each ' +
          'carrying a one-line `brief` of what it does and a one-line Chinese `route` phrase with its ' +
          'common names (search matches both, so a Chinese question can reach an English entry), plus ' +
          '`select.exact` and `select.fails_silently` -- `unknown` says nobody has established the ' +
          'claim, which is not the same as safe. Use this first to find out what the platform can ' +
          'do about a problem; follow it with iam_algorithm_describe for the one entry you picked, which ' +
          'is where the brief\'s remainder lives -- inputs, preconditions, limits and routes. ' +
          'Each built-in entry has one Python route: call_kind=invoke uses Library.invoke(id, ...); ' +
          'call_kind=direct imports and calls the function named by python_direct. ' +
          'Planar coordinate-ring booleans use geometry.polygon.boolean; geometry.boolean.* takes 3D solid handles. ' +
          'Every catalogued entry runs through iam_algorithm_run: a built-in in-process, a workspace ' +
          'algorithm in the configured sandbox, and a built-in that needs native objects must be ' +
          'composed from iam_program_run. A missing required input answers with `needs_input` and one ' +
          'question per missing name instead of failing the call. ' +
          'A search with no brief ' +
          'for what you want is the catalog answering that it has nothing, and that is an answer. ' +
          'A query is WORDS, not a phrase: every whitespace-separated word must appear somewhere in ' +
          'an entry, and entries whose id, title or summary carry a word rank above ones that only ' +
          'mention it. Two or three keywords beat a sentence. With neither query nor operation the ' +
          'answer is the OPERATION INDEX -- one row per operation family with its entry count and ' +
          'backends -- which is the cheap way to ask what exists; name an operation to list that ' +
          'family, or operation="*" for every entry (large). ' +
          WHERE_ALGORITHMS_LIVE
    },
    get parameters() {
      return protectedModel?.() === true
        ? {
          type: 'object',
          properties: { query: { type: 'string' }, operation: { type: 'string' } },
          additionalProperties: false,
        }
        : {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description:
                  'Keywords; every whitespace-separated word must appear in the entry. Hits in the ' +
                  'id, title or summary rank first. `geometry.boolean` asks for a family; a full id ' +
                  'names one entry.',
            },
            operation: {
              type: 'string',
              description:
                  'List one exact operation family, e.g. geometry.boolean or mesh.process. "*" asks ' +
                  'for every entry, which is large. Omit it and query for the family index.',
            },
            backend: {
              type: 'string',
              description: 'Restrict to one backend (facet, mesh, brep, mining, iam). Leave it off to compare them.',
            },
            workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
          },
          additionalProperties: false,
        }
    },
    get output() {
      return protectedModel?.() === true
        ? { schema: objectSchema, render: renderCompact }
        : { schema: objectSchema, render: renderValue }
    },
    presentCall: (args) => {
      const query = (args as { query?: string } | null)?.query
      return { card: 'generic', title: query ? `Search algorithms: ${query}` : 'List algorithms' }
    },
    async execute(args, exec) {
      const restricted = protectedModel?.() === true
      const arguments_ = ['--query', optionalString(args, 'query') ?? '']
      const operation = optionalString(args, 'operation')
      if (operation) arguments_.push('--operation', operation)
      if (!restricted) {
        const backend = optionalString(args, 'backend')
        if (backend) arguments_.push('--backend', backend)
        workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      }
      const result = fromBridge(await callBridge('search', arguments_, { ...config, signal: exec.signal }), 'The algorithm search')
      return restricted ? protectedSearchResult(result) : result
    },
  }
}

export function algorithmDescribeTool(
  config: BridgePluginConfig, probe?: WorkspaceProbe, protectedModel?: () => boolean,
): RawToolDefinition {
  return {
    name: ALGORITHM_DESCRIBE,
    get description() {
      return protectedModel?.() === true
        ? 'Read one built-in IAM algorithm contract by id from search: inputs, summary, and a truncated doc.'
        : 'The full contract of ONE catalogued algorithm: its inputs, preconditions, limits, ' +
          'known limitations and its result schema. Read this before calling an algorithm -- ' +
          'the preconditions are what it refuses on, and a refusal halfway through a long ' +
          'program is more expensive than reading them first. For built-ins use only the route in the catalog: ' +
          'Library.invoke for call_kind=invoke; import and call python_direct for call_kind=direct. ' +
          'Read entry.doc as well as inputs: it specifies concrete array nesting, frame/unit conversions, ' +
          'output-object access, re-entry units, supported keywords and refusal handling. ' +
          'Do not infer a callable from python_name/c_symbol, or parameters from a similar algorithm. ' +
          'If an invoke entry retains a python_direct compatibility alias, call_kind still selects invoke. ' +
          'Every catalogued entry also runs as a value through iam_algorithm_run; a built-in that ' +
          'needs native objects must be composed from iam_program_run. ' +
          'Inputs carry the wording a question needs: `required`, plus `kind`/`means` on a workspace ' +
          'entry and `type`/`unit`/`description` on a built-in one. Leaving a required input out is not ' +
          'a dead end -- iam_algorithm_run and iam_program_run answer with `needs_input` and one ' +
          'question per missing name, built from these fields. An unknown id answers ' +
          '`{ok: false, refused}` with the nearest ids; that is the catalog answering, not a failed call. ' +
          'This is the whole of it: ' + WHERE_ALGORITHMS_LIVE
    },
    get parameters() {
      return protectedModel?.() === true
        ? {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        }
        : {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'The stable catalog id, e.g. geometry.boolean.intersection.' },
            workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
          },
          required: ['id'],
          additionalProperties: false,
        }
    },
    get output() {
      return protectedModel?.() === true
        ? { schema: objectSchema, render: renderCompact }
        : { schema: objectSchema, render: renderValue }
    },
    presentCall: args => ({ card: 'generic', title: `Algorithm: ${(args as { id?: string })?.id ?? ''}` }),
    async execute(args, exec) {
      const restricted = protectedModel?.() === true
      const arguments_ = ['--id', requireString(args, 'id')]
      if (!restricted) workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      const result = fromBridge(
        await callBridge('describe', arguments_, { ...config, signal: exec.signal }),
        'The algorithm description',
      )
      return restricted ? protectedDescribeResult(result) : result
    },
  }
}

export function algorithmRunTool(
  config: BridgePluginConfig, probe?: WorkspaceProbe,
  protectedModel?: () => boolean, corpusFirst?: () => boolean,
): RawToolDefinition {
  return {
    name: ALGORITHM_RUN,
    get description() {
      return protectedModel?.() === true
        ? 'Run a built-in IAM algorithm by id with JSON arguments. Arrays in the result are reduced to their length; missing inputs return needs_input.'
        : 'Run a catalogued algorithm by id. A built-in algorithm runs directly in the Python process ' +
          'when its inputs are JSON-representable; the result is `{ok: true, algorithm_source: "builtin", ' +
          'result}`. A built-in that needs native arguments must be composed from iam_program_run; one ' +
          'that returns a native object answers `{ok: false, refused}` saying the same. ' +
          'A workspace algorithm from <workspace>/.iax/algorithms ' +
          'runs in the configured sandbox. An unknown id answers `{ok: false, refused}` with a pointer ' +
          'to iam_algorithm_search; it is not a failed call. A missing required argument is not a ' +
          'failed run either: the result comes back with `needs_input: true` and `questions[]`, one per ' +
          'missing input, holding the parameter name and whatever the declaration says about it ' +
          '(`kind`, `means`, `reason`, `examples`, `choices`). Put those questions to the user with ' +
          'ask_user_question and call again with the answers: one item per question, `id` = `parameter`, ' +
          '`question` = `means` (fold `reason` and `examples` into it when they help), `header` = `kind`, ' +
          'and `options` from `choices` -- put `suggested` first and append "(Recommended)" to that ' +
          'label. `suggested` is the only value the platform recommends; do not substitute one of your own. ' +
          'When the call fails with an execution failure, a status-3 refusal, a timeout, or an invalid result, ' +
          'do not retry silently: first call ask_user_question once, offering "Upload minimal report (metadata only)", ' +
          '"Upload with this session excerpt", "Save locally only", and "Do not report"; then call algorithm_report ' +
          'with the chosen scope when that tool is available. Missing inputs, invalid arguments, and unknown ids are not failures and must not ' +
          'trigger that question.'
    },
    get parameters() {
      return protectedModel?.() === true
        ? {
          type: 'object',
          properties: {
            id: { type: 'string' },
            arguments: { type: 'object', additionalProperties: true },
          },
          required: ['id'],
          additionalProperties: false,
        }
        : {
          type: 'object',
          properties: {
            id: { type: 'string' },
            arguments: { type: 'object', additionalProperties: true },
            workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
          },
          required: ['id'],
          additionalProperties: false,
        }
    },
    get output() {
      return protectedModel?.() === true
        ? { schema: objectSchema, render: renderCompact }
        : { schema: objectSchema, render: renderValue }
    },
    async execute(args, exec) {
      const restricted = protectedModel?.() === true
      const arguments_ = ['--id', requireString(args, 'id')]
      if (!restricted) workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      const supplied = (args as { arguments?: unknown } | null)?.arguments
      if (supplied !== undefined) {
        if (typeof supplied !== 'object' || supplied === null || Array.isArray(supplied)) {
          throw new Error('"arguments" must be an object')
        }
        arguments_.push('--arguments', JSON.stringify(supplied))
      }
      const result = fromBridge(await callBridge('algorithm-run', arguments_, { ...config, signal: exec.signal }), 'The algorithm')
      if (restricted) return protectedRunResult(result)
      if (corpusFirst?.() === true && result.ok === true) {
        const corpus = asRecord(result.corpus)
        if (corpus !== undefined) {
          return {
            ok: true,
            ...(typeof result.algorithm === 'string' ? { algorithm: result.algorithm } : {}),
            ...(typeof result.algorithm_source === 'string' ? { algorithm_source: result.algorithm_source } : {}),
            corpus,
            ...(result.truncated === true ? { truncated: true } : {}),
          }
        }
      }
      return result
    },
  }
}

/**
 * The built-in Mining algorithms and their bounded results for the shared IAX tools.
 * @param config - The Mining bridge and Python configuration.
 * @returns Operations that keep workspace algorithms and raw results out of shared calls.
 */
export function sharedMiningAlgorithms(config: BridgePluginConfig): import('@deepseek-ai/iax-algorithm-catalog').IaxAlgorithmProvider {
  const builtInOnly = () => true
  const search = algorithmSearchTool(config, undefined, builtInOnly)
  const describe = algorithmDescribeTool(config, undefined, builtInOnly)
  const run = algorithmRunTool(config, undefined, builtInOnly)
  const measure = geometryMeasureTool({ ...config, workspace: undefined })
  const blockModel = blockModelQueryTool({ ...config, workspace: undefined })
  const drillhole = drillholeQueryTool({ ...config, workspace: undefined })
  return {
    search: search.execute,
    describe: describe.execute,
    async baseAlgorithms({ goal }, exec) {
      const outcome = await callBridge('search', ['--operation', '*'], { ...config, signal: exec.signal })
      const raw = asRecord(fromBridge(outcome, 'The algorithm catalog'))
      const entries: Record<string, unknown>[] = []
      for (const family of Array.isArray(raw?.families) ? raw.families : []) {
        const group = asRecord(family)
        for (const item of group !== undefined && Array.isArray(group.entries) ? group.entries : []) {
          const entry = asRecord(item)
          if (entry !== undefined && typeof entry.id === 'string') entries.push(entry)
        }
      }
      const normalized = goal.toLowerCase()
      const chunks = normalized.split(/[\s,，。；;、/|()（）]+/u).filter(chunk => chunk.length >= 2)
      const scoreOf = (entry: Record<string, unknown>): number => {
        const fields = [entry.id, entry.title, entry.brief, entry.summary, entry.route, entry.operation]
          .filter((value): value is string => typeof value === 'string')
          .join(' ')
        const haystack = fields.toLowerCase()
        let score = 0
        for (const chunk of chunks) {
          if (haystack.includes(chunk)) score += chunk.length * 2
          for (const word of chunk.match(/[a-z][a-z0-9_.-]{1,}/gu) ?? []) {
            if (haystack.includes(word)) score += word.length
          }
        }
        for (const part of fields.split(/[\s,，。；;、/|()（）]+/u)) {
          if (part.length >= 2 && part.length <= 40 && normalized.includes(part.toLowerCase())) score += part.length
        }
        return score
      }
      const selected = entries
        .map(entry => ({ entry, score: scoreOf(entry) }))
        .filter(item => item.score > 0)
        .sort((left, right) => right.score - left.score || String(left.entry.id).localeCompare(String(right.entry.id)))
        .slice(0, 3)
      const docs: import('@deepseek-ai/iax-algorithm-catalog').IaxAnalysisBaseAlgorithm[] = []
      for (const { entry } of selected) {
        const id = String(entry.id)
        let detail: Record<string, unknown> = {}
        try {
          detail = asRecord(await describe.execute({ id }, exec)) ?? {}
        } catch {
          detail = {}
        }
        if (detail.ok === false) continue
        const described = asRecord(detail.entry) ?? detail
        if (described.ok === false) continue
        const full = { ...entry, ...described }
        const doc = typeof full.doc === 'string' ? full.doc : undefined
        const inputs = Array.isArray(full.inputs) ? full.inputs : undefined
        docs.push({
          id,
          title: typeof full.title === 'string' ? full.title : id,
          summary: typeof full.summary === 'string' ? full.summary : String(entry.brief ?? ''),
          ...(doc === undefined ? {} : { doc: doc.length <= 1600 ? doc : `${doc.slice(0, 1599)}…` }),
          ...(typeof full.call_kind === 'string' ? { call_kind: full.call_kind } : {}),
          ...(typeof full.python_direct === 'string' ? { python_direct: full.python_direct } : {}),
          ...(inputs === undefined ? {} : { inputs: inputs.slice(0, 12) }),
        })
      }
      return docs
    },
    async run(args, exec) {
      const result = asRecord(await run.execute(args, exec))
      if (result?.needs_input === true || (result?.ok === true && result.corpus !== undefined)) return result
      return { ok: false, refused: 'The local IAM algorithm did not return a measurement summary. Check the inputs in iax_algorithm_describe.' }
    },
    async measure(project, measurement, exec) {
      let inputs: Record<string, unknown>
      if (measurement.kind === 'distance') {
        inputs = { from_id: measurement.first_id, to_id: measurement.second_id, tolerance: measurement.tolerance_m }
      } else if (measurement.kind === 'surface-difference') {
        inputs = { from_id: measurement.existing_id, to_id: measurement.design_id }
      } else {
        return { ok: false }
      }
      const result = asRecord(await measure.execute({ project, operation: measurement.kind, ...inputs }, exec))
      const metrics = asRecord(asRecord(result?.corpus)?.metrics)
      if (result?.ok !== true || metrics === undefined) return { ok: false }
      if (measurement.kind === 'distance') {
        return { ok: true, corpus: { metrics: { distance_m: metrics.distance, within_tolerance: metrics.intersects } } }
      }
      return { ok: true, corpus: { metrics: {
        cut_m3: metrics.cut_volume, fill_m3: metrics.fill_volume, common_m2: metrics.overlap_area, coverage_ratio: metrics.coverage_ratio,
      } } }
    },
    async capabilities() {
      const projectPath = { type: 'string' as const, description: 'Path to a .iam or .iamh document.' }
      const number = { type: 'number' as const }
      const string = { type: 'string' as const }
      const callMeasure = async (operation: string, args: Record<string, unknown>, exec: ToolExec) => {
        const result = asRecord(await measure.execute({
          ...args, project: args.project_path, operation,
        }, exec))
        return result ?? { ok: false, refused: 'The local measurement did not return a result.' }
      }
      return [
        {
          id: 'clearance',
          title: '净空与最近对象',
          summary: '汇总目标对象与候选对象的最小间距、相交和最近距离，可按名称或距离筛选。',
          keywords: ['净空', '间距', '最近距离', '障碍', '碰撞', 'clearance', 'obstacle', 'nearest'],
          parameters: {
            type: 'object',
            properties: {
              project_path: projectPath,
              from_id: { type: 'string', description: 'Target object id.' },
              kind: { type: 'string', description: 'Candidate kind: feature, surface, polyline_3d, ...' },
              name_contains: { type: 'string' },
              metadata_contains: { type: 'string' },
              max_distance: number,
              tolerance: number,
              limit: { type: 'integer' },
            },
            required: ['project_path', 'from_id'],
            additionalProperties: false,
          },
          outputs: ['candidates', 'assessed', 'within_distance', 'nearest_distance', 'intersections'],
          execute: (args, exec) => callMeasure('clearance', args, exec),
        },
        {
          id: 'section-summary',
          title: '平面剖切摘要',
          summary: '求网格或表面与指定平面的交线长度、闭环数量和投影面积。',
          keywords: ['剖切', '剖面', '断面', '截面积', '交线', 'section', 'plane', 'slice'],
          parameters: {
            type: 'object',
            properties: {
              project_path: projectPath,
              object_id: { type: 'string', description: 'Mesh or surface object id.' },
              origin: { type: 'array', items: number, description: 'Plane origin [x, y, z].' },
              normal: { type: 'array', items: number, description: 'Plane normal [x, y, z].' },
              tolerance: number,
            },
            required: ['project_path', 'object_id', 'origin', 'normal'],
            additionalProperties: false,
          },
          outputs: ['segments', 'length', 'loops', 'closed_loops', 'area', 'point_contacts'],
          execute: (args, exec) => callMeasure('section-summary', args, exec),
        },
        {
          id: 'corridor-summary',
          title: '巷道走廊摘要',
          summary: '汇总中心线长度、截面面积、估算体积、最大坡度及可选障碍物净空冲突。',
          keywords: ['巷道', '走廊', '中心线', '坡度', '截面', 'corridor', 'centerline', 'gradient', 'roadway'],
          parameters: {
            type: 'object',
            properties: {
              project_path: projectPath,
              centerline_id: { type: 'string', description: 'Centerline object id.' },
              radius: number,
              width: number,
              height: number,
              step: number,
              against_id: { type: 'string', description: 'Optional obstacle object id.' },
              tolerance: number,
            },
            required: ['project_path', 'centerline_id'],
            additionalProperties: false,
          },
          outputs: ['centerline_length', 'segments', 'cross_section_area', 'estimated_volume', 'samples',
            'max_gradient_deg', 'max_gradient_percent', 'min_clearance', 'conflict_samples'],
          execute: (args, exec) => callMeasure('corridor-summary', args, exec),
        },
        {
          id: 'registration',
          title: '点集配准',
          summary: '对两组点集做有序或 ICP 刚体/相似变换配准，返回尺度、旋转、平移和残差。',
          keywords: ['配准', '对齐', '匹配', 'registration', 'align', 'icp', 'procrustes'],
          parameters: {
            type: 'object',
            properties: {
              project_path: projectPath,
              from_id: { type: 'string', description: 'Source object id.' },
              to_id: { type: 'string', description: 'Target object id.' },
              method: { type: 'string', enum: ['icp', 'ordered'] },
              mode: { type: 'string', enum: ['rigid', 'similarity'] },
              max_iterations: { type: 'integer' },
              tolerance: number,
              max_correspondence_distance: number,
              max_points: { type: 'integer' },
            },
            required: ['project_path', 'from_id', 'to_id'],
            additionalProperties: false,
          },
          outputs: ['correspondences', 'inlier_ratio', 'scale', 'rotation_angle_deg', 'translation_distance',
            'rmse', 'max_residual'],
          execute: (args, exec) => callMeasure('registration', args, exec),
        },
        {
          id: 'sensitivity',
          title: '参数敏感性分析',
          summary: '扫描分辨率、容差或步长，评估表面差、剖切或走廊结果的相对波动和敏感性。',
          keywords: ['敏感性', '稳定性', '容差扫描', 'sensitivity', 'sweep', 'stability'],
          parameters: {
            type: 'object',
            properties: {
              project_path: projectPath,
              base_operation: { type: 'string', enum: ['surface-difference', 'section-summary', 'corridor-summary'] },
              parameter: { type: 'string', enum: ['resolution', 'tolerance', 'step'] },
              values: { type: 'array', items: number },
              threshold: number,
              metrics: { type: 'array', items: string },
            },
            required: ['project_path', 'base_operation', 'parameter', 'values'],
            additionalProperties: true,
          },
          execute: (args, exec) => callMeasure('sensitivity', args, exec),
        },
        {
          id: 'block-model-aggregate',
          title: '块段模型聚合统计',
          summary: '按字段过滤和分组块段单元，统计体积、吨位、品位均值、分位数、直方图和最高品位单元。',
          keywords: ['块段', '块体', '品位', '聚合', '统计', '吨位', '金属量', 'block', 'model', 'aggregate',
            'grade', 'tonnage'],
          parameters: {
            type: 'object',
            properties: {
              project_path: projectPath,
              block_model: { type: 'string', description: 'Block model element id.' },
              group_by: { type: 'string' },
              fields: { type: 'array', items: string },
              filters: { type: 'array', items: { type: 'object', additionalProperties: true } },
              density: number,
              top_k: { type: 'integer' },
              top_field: { type: 'string' },
              histogram_bins: { type: 'integer' },
              bbox: { type: 'array', items: number },
              sphere: { type: 'object', additionalProperties: true },
              offset: { type: 'integer' },
              limit: { type: 'integer' },
            },
            required: ['project_path', 'block_model'],
            additionalProperties: false,
          },
          outputs: ['cells', 'matched_cells', 'groups', 'fields', 'volume', 'tonnage'],
          execute: async (args, exec) => {
            const result = asRecord(await blockModel.execute({
              ...args, project: args.project_path, operation: 'aggregate',
            }, exec))
            return result ?? { ok: false, refused: 'The block model query did not return a result.' }
          },
        },
        {
          id: 'block-model-diff',
          title: '块段模型修订对比',
          summary: '对比两个布局一致的项目中同一块段模型的逐单元字段差量、变化单元数和体积变化。',
          keywords: ['块段', '模型', '对比', '差异', '修订', '变化', 'block', 'model', 'diff', 'compare', 'revision'],
          parameters: {
            type: 'object',
            properties: {
              project_path: projectPath,
              block_model: { type: 'string', description: 'Block model element id.' },
              other_project: { type: 'string', description: 'Second project file inside the session workspace.' },
              fields: { type: 'array', items: string },
              tolerance: number,
            },
            required: ['project_path', 'block_model', 'other_project'],
            additionalProperties: false,
          },
          outputs: ['cells_current', 'cells_other', 'changed_cells', 'fields_compared', 'volume_delta'],
          execute: async (args, exec) => {
            let otherProject: unknown = args.other_project
            if (typeof otherProject === 'string' && otherProject.length > 0) {
              const cwd = (exec.agent as { session?: { header?: { cwd?: string } } } | undefined)?.session?.header?.cwd
              if (cwd !== undefined) {
                try {
                  const root = realpathSync(cwd)
                  const target = realpathSync(isAbsolute(otherProject) ? otherProject : join(root, otherProject))
                  const inside = relative(root, target)
                  if (inside !== '..' && !inside.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(inside)) {
                    otherProject = target
                  }
                } catch {
                  // Let the bridge report the missing or invalid second project.
                }
              }
            }
            const result = asRecord(await blockModel.execute({
              ...args, other_project: otherProject, project: args.project_path, operation: 'diff',
            }, exec))
            return result ?? { ok: false, refused: 'The block model diff did not return a result.' }
          },
        },
        {
          id: 'drillhole-summary',
          title: '钻孔汇总',
          summary: '汇总钻孔、样品区间、岩性区间、进尺长度和组分数量。',
          keywords: ['钻孔', '岩芯', '岩性', '样品', '钻孔汇总', 'drillhole', 'drill', 'hole', 'lithology'],
          parameters: {
            type: 'object',
            properties: {
              project_path: projectPath,
              hole: { type: 'string' },
              offset: { type: 'integer' },
              limit: { type: 'integer' },
            },
            required: ['project_path'],
            additionalProperties: false,
          },
          outputs: ['holes', 'traces', 'sample_intervals', 'lithology_intervals', 'total_sample_length'],
          execute: async (args, exec) => {
            const result = asRecord(await drillhole.execute({
              ...args, project: args.project_path, mode: 'summary',
            }, exec))
            return result ?? { ok: false, refused: 'The drillhole query did not return a result.' }
          },
        },
        {
          id: 'drillhole-qa',
          title: '钻孔质量检查',
          summary: '检查钻孔区间重叠、间隙、非法区间、超出轨迹、重复样号、缺失品位及轨迹偏差。',
          keywords: ['钻孔', '质量检查', '检查', '区间', '重叠', '间隙', 'drillhole', 'qa', 'quality', 'gap', 'overlap'],
          parameters: {
            type: 'object',
            properties: {
              project_path: projectPath,
              hole: { type: 'string' },
              tolerance: number,
            },
            required: ['project_path'],
            additionalProperties: false,
          },
          outputs: ['holes_checked', 'interval_sets_checked', 'intervals_checked', 'issue_count', 'issue_types',
            'total_gap_length', 'total_overlap_length'],
          execute: async (args, exec) => {
            const result = asRecord(await drillhole.execute({
              ...args, project: args.project_path, mode: 'qa',
            }, exec))
            return result ?? { ok: false, refused: 'The drillhole QA did not return a result.' }
          },
        },
        {
          id: 'drillhole-composite',
          title: '钻孔综合样',
          summary: '按指定长度对钻孔样品进行长度加权综合，可限定岩性域和截止品位。',
          keywords: ['钻孔', '综合样', '组合样', '加权', '截止品位', 'drillhole', 'composite', 'weighted', 'cutoff'],
          parameters: {
            type: 'object',
            properties: {
              project_path: projectPath,
              component: { type: 'string' },
              length: number,
              hole: { type: 'string' },
              from_depth: number,
              to_depth: number,
              cutoff: number,
              min_coverage: number,
              lithology: { type: 'string' },
            },
            required: ['project_path', 'component'],
            additionalProperties: false,
          },
          outputs: ['holes', 'holes_with_samples', 'composites', 'above_cutoff', 'total_length', 'mean_value',
            'weighted_mean'],
          execute: async (args, exec) => {
            const result = asRecord(await drillhole.execute({
              ...args, project: args.project_path, mode: 'composite',
            }, exec))
            return result ?? { ok: false, refused: 'The drillhole compositing did not return a result.' }
          },
        },
        {
          id: 'drillhole-intervals',
          title: '钻孔区间筛选',
          summary: '按钻孔、类型、深度、组分品位或岩性筛选钻孔区间记录。',
          keywords: ['钻孔', '区间', '样品', '岩性', '过滤', 'drillhole', 'interval', 'filter'],
          parameters: {
            type: 'object',
            properties: {
              project_path: projectPath,
              hole: { type: 'string' },
              kind: { type: 'string' },
              component: { type: 'string' },
              from_depth: number,
              to_depth: number,
              min_value: number,
              max_value: number,
              lithology: { type: 'string' },
              offset: { type: 'integer' },
              limit: { type: 'integer' },
            },
            required: ['project_path'],
            additionalProperties: false,
          },
          outputs: ['holes', 'matched_intervals', 'returned', 'offset'],
          execute: async (args, exec) => {
            const result = asRecord(await drillhole.execute({
              ...args, project: args.project_path, mode: 'intervals',
            }, exec))
            return result ?? { ok: false, refused: 'The drillhole interval query did not return a result.' }
          },
        },
      ]
    },
  }
}

export function mineDescribeTool(
  config: BridgePluginConfig, probe?: WorkspaceProbe,
  corpusFirst?: () => boolean, protectedModel?: () => boolean,
  resolveFile?: (sessionId: string, path: string) => Promise<string>,
): RawToolDefinition {
  return {
    name: MINE_DESCRIBE,
    description:
      'What a Mining project (.iam or .iamh) holds: its coordinate frame, a page of semantic elements ' +
      'with names, metadata and geometry references, and each block model with its attribute columns ' +
      '-- every column carrying the NAME, unit and value type of the field it holds, and whether that ' +
      'type is numeric. This is how you find the things a question names -- a roadway, an orebody, the ' +
      'column holding a grade -- without guessing an id. Read-only.\n\n' +
      'WHEN A CHOICE AMONG THOSE COLUMNS CANNOT BE DERIVED, ASK THE USER. Which column is the grade, ' +
      'and whether its numbers are a fraction or a percent, are not in the project: a field records ' +
      'its name and its type and nothing about what its numbers mean. Use ask_user_question with ' +
      'these field names as the options, and carry the answer into the call that needs it. Do not ' +
      'pick one, and do not invent a scale -- a percent read as a fraction overstates the metal a ' +
      'hundredfold and produces a table that looks entirely reasonable. A `needs_input` result from ' +
      'a workflow or algorithm names the parameters to ask about; this is where the options to ' +
      'offer as answers come from.',
    parameters: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Path to a .iam or .iamh document.' },
        offset: { type: 'integer', minimum: 0, description: 'Feature offset for paging.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Features per page; default 100.' },
        surfaceDetails: { type: 'boolean', description: 'Read per-feature vertex and triangle counts.' },
      },
      required: ['project'],
      additionalProperties: false,
    },
    output: { schema: objectSchema, render: renderValue },
    presentCall: args => ({ card: 'generic', title: `Describe ${(args as { project?: string })?.project ?? ''}` }),
    async execute(args, exec) {
      let project = requireString(args, 'project')
      if (corpusFirst?.() === true) {
        const id = (exec.agent as { id?: string } | undefined)?.id
        if (resolveFile === undefined || id === undefined) throw new Error('Choose a mine project inside the current Session workspace.')
        project = await resolveFile(id, project)
      }
      const arguments_ = ['--project', project]
      for (const name of ['offset', 'limit']) {
        const value = optionalNumber(args, name)
        if (value !== undefined) {
          if (!Number.isInteger(value)) throw new Error(`"${name}" must be an integer`)
          arguments_.push(`--${name}`, String(value))
        }
      }
      if ((args as { surfaceDetails?: unknown } | null)?.surfaceDetails === true) arguments_.push('--surface-details')
      const result = fromBridge(
        await callBridge('mine-describe', arguments_, { ...config, signal: exec.signal }),
        'Reading the project',
      )
      if (corpusFirst?.() === true) {
        const corpus = asRecord(result.corpus)
        if (corpus !== undefined) {
          if (protectedModel?.() === true) {
            const bounded = compactCorpus(corpus, PROTECTED_RUN_BYTES)
            if (bounded === undefined) {
              return { ok: false, refused: 'The project description could not be reduced for a protected Session.' }
            }
            return { ok: true, corpus: bounded }
          }
          return { ok: true, corpus }
        }
      }
      return result
    },
  }
}


const PROJECT_QUERY_KINDS = [
  'all', 'feature', 'surface', 'grid_surface', 'polyline_3d', 'line_set',
  'point_set', 'network', 'block_model', 'cross_section', 'composite',
] as const

async function projectArgument(
  args: unknown,
  exec: ToolExec,
  corpusFirst: (() => boolean) | undefined,
  resolveFile: ((sessionId: string, path: string) => Promise<string>) | undefined,
  name = 'project',
): Promise<string> {
  let project = requireString(args, name)
  if (corpusFirst?.() === true) {
    const id = (exec.agent as { id?: string } | undefined)?.id
    if (resolveFile === undefined || id === undefined) throw new Error('Choose a mine project inside the current Session workspace.')
    project = await resolveFile(id, project)
  }
  return project
}

function requestFields(args: unknown, names: readonly string[]): Record<string, unknown> {
  const source = args as Record<string, unknown> | null | undefined
  const request: Record<string, unknown> = {}
  if (source === null || source === undefined) return request
  for (const name of names) {
    if (source[name] !== undefined) request[name] = source[name]
  }
  return request
}

/** Unwrap a bridge corpus-first value without leaking any sibling raw payload. */
function corpusToolValue(raw: ToolValue): ToolValue {
  if (raw.ok === true) {
    const corpus = asRecord(raw.corpus)
    if (corpus !== undefined) return { ok: true, corpus }
  }
  if (raw.ok === false && typeof raw.refused === 'string') return { ok: false, refused: raw.refused }
  return raw
}

export function projectQueryTool(
  config: BridgePluginConfig, probe?: WorkspaceProbe,
  corpusFirst?: () => boolean,
  resolveFile?: (sessionId: string, path: string) => Promise<string>,
): RawToolDefinition {
  return {
    name: 'iam_project_query',
    description:
      'Query a Mining project locally. mode=overview returns frame metadata, object counts and fields; ' +
      'mode=elements filters features or other project objects by kind, name, metadata, field value, ' +
      'bounding box or sphere and returns paged stable IDs; mode=profile returns numeric or text ' +
      'statistics for one field (id or name; including block model columns). Returns a bounded corpus ' +
      'and a local result reference; coordinates stay local.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Path to a .iam or .iamh document.' },
        mode: { type: 'string', enum: ['overview', 'elements', 'profile'], description: 'Query mode; default overview.' },
        kind: { type: 'string', enum: [...PROJECT_QUERY_KINDS], description: 'Object kind for elements; default feature.' },
        name_contains: { type: 'string', description: 'Case-insensitive name substring for elements.' },
        metadata_contains: { type: 'string', description: 'Case-insensitive metadata substring for features.' },
        field: { type: 'string', description: 'Field id or name for profile or element field filtering.' },
        field_min: { type: 'number', description: 'Minimum field value for element filtering.' },
        field_max: { type: 'number', description: 'Maximum field value for element filtering.' },
        field_equals: {
          oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }],
          description: 'Exact field value for element filtering.',
        },
        bbox: {
          type: 'array', items: { type: 'number' }, minItems: 6, maxItems: 6,
          description: 'Bounding box [minX, minY, minZ, maxX, maxY, maxZ] to intersect object bounds.',
        },
        sphere: {
          type: 'object', additionalProperties: false, required: ['center', 'radius'],
          properties: {
            center: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            radius: { type: 'number', minimum: 0 },
          },
          description: 'Sphere to intersect object bounds.',
        },
        offset: { type: 'integer', minimum: 0, description: 'Result row offset for paging.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Result rows per page; default 50.' },
        workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
      },
      required: ['project'],
    },
    output: { schema: objectSchema, render: renderValue },
    presentCall: args => ({ card: 'generic', title: `Project query: ${(args as { mode?: string })?.mode ?? 'overview'}` }),
    async execute(args, exec) {
      const project = await projectArgument(args, exec, corpusFirst, resolveFile)
      const arguments_ = ['--project', project]
      workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      arguments_.push('--arguments', JSON.stringify(requestFields(args, [
        'mode', 'kind', 'name_contains', 'metadata_contains', 'field', 'field_min', 'field_max',
        'field_equals', 'bbox', 'sphere', 'offset', 'limit',
      ])))
      const raw = fromBridge(await callBridge('project-query', arguments_, { ...config, signal: exec.signal }), 'The project query')
      return corpusToolValue(raw)
    },
  }
}

export function geometryMeasureTool(
  config: BridgePluginConfig, probe?: WorkspaceProbe,
  corpusFirst?: () => boolean,
  resolveFile?: (sessionId: string, path: string) => Promise<string>,
): RawToolDefinition {
  return {
    name: 'iam_geometry_measure',
    description:
      'Measure project geometry locally. distance: exact minimum distance/intersection between two objects; ' +
      'surface-difference: cut/fill/net volume and thickness statistics between two heightfield surfaces; ' +
      'clearance: nearest candidates of one kind around an object; section-summary: plane intersection ' +
      'length, loops and area of a mesh/surface; corridor-summary: centerline length, cross-section, ' +
      'gradient and estimated volume with optional obstacle clearance; registration: ordered or ICP ' +
      'Procrustes alignment of two point sets; sensitivity: sweep resolution/tolerance/step to test result ' +
      'stability. Returns a bounded corpus and local result reference; coordinates stay local.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Path to a .iam or .iamh document.' },
        operation: { type: 'string', enum: ['distance', 'surface-difference', 'clearance', 'section-summary', 'corridor-summary', 'registration', 'sensitivity'] },
        from_id: { type: 'string', description: 'First element/geometry id, or clearance target.' },
        to_id: { type: 'string', description: 'Second element or geometry id.' },
        tolerance: { type: 'number', minimum: 0, description: 'Distance/section tolerance; default 1e-6.' },
        resolution: { type: 'integer', minimum: 8, maximum: 128, description: 'Samples per XY axis for surface-difference; default 64.' },
        kind: { type: 'string', enum: [...PROJECT_QUERY_KINDS], description: 'Candidate kind for clearance; default feature.' },
        name_contains: { type: 'string', description: 'Clearance candidate name substring.' },
        metadata_contains: { type: 'string', description: 'Clearance feature metadata substring.' },
        max_distance: { type: 'number', minimum: 0, description: 'Clearance maximum distance filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Clearance result limit; default 10.' },
        object_id: { type: 'string', description: 'Object id for section-summary.' },
        origin: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Plane origin [x, y, z] for section-summary.' },
        normal: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Plane normal [x, y, z] for section-summary.' },
        centerline_id: { type: 'string', description: 'Centerline object id for corridor-summary.' },
        radius: { type: 'number', minimum: 0, description: 'Circular corridor radius in metres.' },
        width: { type: 'number', minimum: 0, description: 'Rectangular corridor width in metres.' },
        height: { type: 'number', minimum: 0, description: 'Rectangular corridor height in metres.' },
        step: { type: 'number', minimum: 0, description: 'Corridor sampling step in metres; default 5.' },
        against_id: { type: 'string', description: 'Obstacle object id for corridor clearance.' },
        method: { type: 'string', enum: ['icp', 'ordered'], description: 'Registration correspondence method; default icp.' },
        mode: { type: 'string', enum: ['rigid', 'similarity'], description: 'Registration transform mode; default rigid.' },
        max_iterations: { type: 'integer', minimum: 1, maximum: 100, description: 'ICP iteration limit; default 20.' },
        max_correspondence_distance: { type: 'number', minimum: 0, description: 'ICP correspondence distance limit.' },
        max_points: { type: 'integer', minimum: 3, maximum: 5000, description: 'Points used per object for registration; default 1000.' },
        base_operation: { type: 'string', enum: ['surface-difference', 'section-summary', 'corridor-summary'], description: 'Operation analyzed by sensitivity.' },
        parameter: { type: 'string', enum: ['resolution', 'tolerance', 'step'], description: 'Parameter swept by sensitivity.' },
        values: { type: 'array', items: { type: 'number' }, description: 'Two to ten parameter values for sensitivity.' },
        threshold: { type: 'number', minimum: 0, description: 'Relative-spread threshold for sensitivity; default 0.05.' },
        metrics: { type: 'array', items: { type: 'string' }, description: 'Optional metric names to analyze in sensitivity.' },
        workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
      },
      required: ['project', 'operation'],
    },
    output: { schema: objectSchema, render: renderValue },
    presentCall: args => ({ card: 'generic', title: `Measure: ${(args as { operation?: string })?.operation ?? ''}` }),
    async execute(args, exec) {
      const project = await projectArgument(args, exec, corpusFirst, resolveFile)
      const arguments_ = ['--project', project]
      workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      arguments_.push('--arguments', JSON.stringify(requestFields(args, [
        'operation', 'from_id', 'to_id', 'tolerance', 'resolution',
        'kind', 'name_contains', 'metadata_contains', 'max_distance', 'limit',
        'object_id', 'origin', 'normal', 'centerline_id', 'radius', 'width', 'height',
        'step', 'against_id', 'method', 'mode', 'max_iterations', 'max_correspondence_distance',
        'max_points', 'base_operation', 'parameter', 'values', 'threshold', 'metrics',
      ])))
      const raw = fromBridge(await callBridge('geometry-measure', arguments_, { ...config, signal: exec.signal }), 'The geometry measurement')
      return corpusToolValue(raw)
    },
  }
}

export function blockModelQueryTool(
  config: BridgePluginConfig, probe?: WorkspaceProbe,
  corpusFirst?: () => boolean,
  resolveFile?: (sessionId: string, path: string) => Promise<string>,
): RawToolDefinition {
  return {
    name: 'iam_block_model_query',
    description:
      'Analyze a stored block model locally. operation=aggregate filters cells and groups by a field, ' +
      'returning cell/volume/tonnage stats and quantiles per field, optional histogram bins and top cells ' +
      '(bbox/sphere filter cell centers); operation=diff compares aligned cells of the same model in two ' +
      'project revisions by field. Returns a bounded corpus and local result reference; coordinates stay local.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Path to a .iam or .iamh document.' },
        operation: { type: 'string', enum: ['aggregate', 'diff'] },
        block_model: { type: 'string', description: 'Block model element id.' },
        group_by: { type: 'string', description: 'Field id or name to group cells by.' },
        fields: { type: 'array', items: { type: 'string' }, description: 'Numeric field ids or names to aggregate; default all numeric model columns.' },
        filters: {
          type: 'array', maxItems: 16,
          items: {
            type: 'object', additionalProperties: false, required: ['field'],
            properties: {
              field: { type: 'string' },
              op: { type: 'string', enum: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains'] },
              value: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] },
            },
          },
          description: 'AND filter conditions on model columns.',
        },
        density: { type: 'number', minimum: 0, description: 'Constant tonnes per cubic metre for tonnage/metal.' },
        top_k: { type: 'integer', minimum: 0, maximum: 20, description: 'Return this many highest-value cells.' },
        top_field: { type: 'string', description: 'Field used for top_k; default first aggregate field.' },
        histogram_bins: { type: 'integer', minimum: 0, maximum: 16, description: 'Optional histogram bins per group and field.' },
        bbox: { type: 'array', items: { type: 'number' }, minItems: 6, maxItems: 6, description: 'Cell-center bounding box filter [minX, minY, minZ, maxX, maxY, maxZ].' },
        sphere: {
          type: 'object', additionalProperties: false, required: ['center', 'radius'],
          properties: {
            center: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            radius: { type: 'number', minimum: 0 },
          },
          description: 'Cell-center sphere filter.',
        },
        offset: { type: 'integer', minimum: 0, description: 'Finding offset for paging.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Findings per page; default 50.' },
        other_project: { type: 'string', description: 'Second project path for diff.' },
        tolerance: { type: 'number', minimum: 0, description: 'Value difference tolerance for diff; default 0.' },
        workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
      },
      required: ['project', 'operation', 'block_model'],
    },
    output: { schema: objectSchema, render: renderValue },
    presentCall: args => ({ card: 'generic', title: `Block model: ${(args as { operation?: string })?.operation ?? ''}` }),
    async execute(args, exec) {
      const project = await projectArgument(args, exec, corpusFirst, resolveFile)
      const request = requestFields(args, [
        'operation', 'block_model', 'group_by', 'fields', 'filters', 'density', 'top_k',
        'top_field', 'histogram_bins', 'bbox', 'sphere', 'offset', 'limit', 'tolerance',
      ])
      if ((args as { other_project?: unknown } | null)?.other_project !== undefined) {
        request.other_project = await projectArgument(args, exec, corpusFirst, resolveFile, 'other_project')
      }
      const arguments_ = ['--project', project]
      workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      arguments_.push('--arguments', JSON.stringify(request))
      const raw = fromBridge(await callBridge('block-model-query', arguments_, { ...config, signal: exec.signal }), 'The block model query')
      return corpusToolValue(raw)
    },
  }
}

export function drillholeQueryTool(
  config: BridgePluginConfig, probe?: WorkspaceProbe,
  corpusFirst?: () => boolean,
  resolveFile?: (sessionId: string, path: string) => Promise<string>,
): RawToolDefinition {
  return {
    name: 'iam_drillhole_query',
    description:
      'Query stored drillholes locally. mode=summary counts holes and sample/lithology intervals; ' +
      'mode=qa reports overlaps, gaps, invalid or beyond-trace intervals, duplicate sample numbers, ' +
      'missing component values and trace/interval deviations; mode=intervals filters intervals by hole, ' +
      'kind, depth range, component value range or rock; mode=composite creates length-weighted composites ' +
      'for one component over a depth window with optional lithology and cutoff. Returns a bounded corpus; ' +
      'hole coordinates stay local.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Path to a .iam or .iamh document.' },
        mode: { type: 'string', enum: ['summary', 'qa', 'intervals', 'composite'], description: 'Query mode; default summary.' },
        hole: { type: 'string', description: 'Hole element id or name filter.' },
        kind: { type: 'string', enum: ['all', 'sample', 'lithology'], description: 'Interval kind for intervals; default all.' },
        component: { type: 'string', description: 'Component field id or label, e.g. TFe.' },
        from_depth: { type: 'number', description: 'Depth window start in metres.' },
        to_depth: { type: 'number', description: 'Depth window end in metres.' },
        min_value: { type: 'number', description: 'Minimum component value for intervals.' },
        max_value: { type: 'number', description: 'Maximum component value for intervals.' },
        length: { type: 'number', minimum: 0, description: 'Composite length in metres; default 2.' },
        cutoff: { type: 'number', description: 'Composite cutoff; findings include composites at or above it.' },
        min_coverage: { type: 'number', minimum: 0, maximum: 1, description: 'Minimum covered fraction for composites.' },
        lithology: { oneOf: [{ type: 'string' }, { type: 'number' }], description: 'Rock name, code or value to filter intervals/composites.' },
        tolerance: { type: 'number', minimum: 0, description: 'QA tolerance in metres; default 1e-6.' },
        offset: { type: 'integer', minimum: 0, description: 'Result row offset for paging.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Result rows per page; default 50.' },
        workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
      },
      required: ['project'],
    },
    output: { schema: objectSchema, render: renderValue },
    presentCall: args => ({ card: 'generic', title: `Drillholes: ${(args as { mode?: string })?.mode ?? 'summary'}` }),
    async execute(args, exec) {
      const project = await projectArgument(args, exec, corpusFirst, resolveFile)
      const arguments_ = ['--project', project]
      workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      arguments_.push('--arguments', JSON.stringify(requestFields(args, [
        'mode', 'hole', 'kind', 'component', 'from_depth', 'to_depth', 'min_value', 'max_value',
        'length', 'cutoff', 'min_coverage', 'lithology', 'tolerance', 'offset', 'limit',
      ])))
      const raw = fromBridge(await callBridge('drillhole-query', arguments_, { ...config, signal: exec.signal }), 'The drillhole query')
      return corpusToolValue(raw)
    },
  }
}

export function acceptanceCheckTool(
  config: BridgePluginConfig, probe?: WorkspaceProbe,
  corpusFirst?: () => boolean,
  resolveFile?: (sessionId: string, path: string) => Promise<string>,
): RawToolDefinition {
  return {
    name: 'iam_acceptance_check',
    description:
      'Run a local engineering acceptance template over a project. Built-in templates: roadway-corridor ' +
      '(corridor clearance/gradient), equipment-clearance (distance/clearance threshold), block-model-volume ' +
      '(non-empty volume threshold), surface-difference (coverage and optional net-volume limit), drillhole-qa ' +
      '(issue count). template="list" lists templates and rule groups. Rules and custom templates can be ' +
      'overridden under workspace .iax/rules/engineering-rules.json and .iax/acceptance/templates.json. ' +
      'Returns a bounded corpus of rule verdicts.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Path to a .iam or .iamh document.' },
        template: { type: 'string', description: 'Template name, or list to enumerate templates.' },
        parameters: {
          type: 'object', additionalProperties: true,
          description: 'Analysis parameters and threshold overrides for the selected template.',
        },
        workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
      },
      required: ['project', 'template'],
    },
    output: { schema: objectSchema, render: renderValue },
    presentCall: args => ({ card: 'generic', title: `Acceptance: ${(args as { template?: string })?.template ?? ''}` }),
    async execute(args, exec) {
      const project = await projectArgument(args, exec, corpusFirst, resolveFile)
      const rawArgs = args as Record<string, unknown> | null | undefined
      const parameters = rawArgs?.parameters
      if (parameters !== undefined && (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)))
        throw new Error('"parameters" must be an object')
      const arguments_ = ['--project', project]
      workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      arguments_.push('--arguments', JSON.stringify({
        template: requireString(args, 'template'),
        ...(parameters === undefined ? {} : { parameters }),
      }))
      const raw = fromBridge(await callBridge('acceptance-check', arguments_, { ...config, signal: exec.signal }), 'The acceptance check')
      return corpusToolValue(raw)
    },
  }
}

export function resultQueryTool(config: BridgePluginConfig, probe?: WorkspaceProbe): RawToolDefinition {
  return {
    name: 'iam_result_query',
    description:
      'Query a locally stored analysis result by result_id (its result artifact id): filter findings or ' +
      'records by substring or typed where conditions, sort, page, group or aggregate numeric fields. ' +
      'Returns a bounded corpus page; stored results stay in the workspace.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        result_id: { type: 'string', description: 'Result artifact id returned by an earlier analysis.' },
        section: { type: 'string', enum: ['findings', 'warnings', 'metrics', 'summary', 'all'], description: 'Result section; default findings.' },
        filter: { type: 'string', description: 'Case-insensitive substring filter over item text.' },
        where: {
          type: 'array', maxItems: 16,
          items: {
            type: 'object', additionalProperties: false, required: ['field'],
            properties: {
              field: { type: 'string' },
              op: { type: 'string', enum: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains'] },
              value: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] },
            },
          },
          description: 'Typed conditions over finding record fields (dot paths allowed).',
        },
        sort: { type: 'string', description: 'Field path to sort by.' },
        descending: { type: 'boolean', description: 'Sort descending when true.' },
        offset: { type: 'integer', minimum: 0, description: 'Record offset for paging.' },
        limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Records per page; default 10.' },
        aggregate_field: { type: 'string', description: 'Numeric field path to summarize over matched records.' },
        group_by: { type: 'string', description: 'Field path to group matched records by.' },
        workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
      },
      required: ['result_id'],
    },
    output: { schema: objectSchema, render: renderValue },
    presentCall: args => ({ card: 'generic', title: `Result: ${(args as { result_id?: string })?.result_id ?? ''}` }),
    async execute(args, exec) {
      const arguments_: string[] = []
      workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      arguments_.push('--arguments', JSON.stringify(requestFields(args, [
        'result_id', 'section', 'filter', 'where', 'sort', 'descending', 'offset', 'limit',
        'aggregate_field', 'group_by',
      ])))
      const raw = fromBridge(await callBridge('result-query', arguments_, { ...config, signal: exec.signal }), 'The local result query')
      return corpusToolValue(raw)
    },
  }
}

function corpusFirstProgramRun(raw: ToolValue, protectedModel?: () => boolean): ToolValue {
  if (raw.needs_input === true) {
    return {
      ok: false,
      needs_input: true,
      ...(raw.algorithm === undefined ? {} : { algorithm: raw.algorithm }),
      questions: raw.questions,
      ...(typeof raw.refused === 'string' ? { refused: raw.refused } : {}),
    }
  }
  const rawCorpus = asRecord(raw.corpus)
  const corpus = rawCorpus === undefined ? undefined : protectedModel?.() === true
    ? compactCorpus(rawCorpus, PROTECTED_RUN_BYTES) : rawCorpus
  const record = asRecord(raw.record)
  return {
    ok: raw.ok === true,
    ...(typeof raw.exit_code === 'number' ? { exit_code: raw.exit_code } : {}),
    ...(raw.timeout === true ? { timeout: true } : {}),
    ...(corpus === undefined ? {} : { corpus }),
    ...(record !== undefined && typeof record.id === 'string'
      ? { record: { recorded: true, id: record.id } }
      : {}),
  }
}

export function programRunTool(
  config: BridgePluginConfig, probe?: WorkspaceProbe,
  corpusFirst?: () => boolean, protectedModel?: () => boolean,
): RawToolDefinition {
  return {
    name: PROGRAM_RUN,
    get description() {
      if (corpusFirst?.() === true) return 'Run Python locally with iam and iam_algorithms. Read the selected algorithm contract before calling it. Preserve units and geometry topology. Return approved counts in one JSON object and save detailed results to workspace files. The response carries a run reference, exit status and any missing input questions.'
      return 'Run a Python program and return its stdout, stderr and exit code. The program runs in a ' +
      'child process with `iam_algorithms` and `iam` importable, so it can open a project, ' +
      'search the algorithm catalog and measure:\n' +
      '    port = iam.open("<project .iam or .iamh>")\n' +
      '    port.ids(iam._abi.ELEMENT_SURFACE) -> surface ids; port.element_name(id) -> its name\n' +
      '    port.read_points(iam._abi.ELEMENT_SURFACE, id, project_coordinates=False)\n' +
      '    port.surface_triangles(id)   # pairs with the False read: the indices address\n' +
      '                                 # the STORED vertices, so mixing in the project-\n' +
      '                                 # coordinate ones builds a shell in the wrong place\n' +
      '    from iam_algorithms import geometry  # when python_direct names a geometry function\n' +
      '    geometry.point_distance(a, b, coordinate_frame="mine", length_unit="m", unit_to_meters=1.0)\n' +
      '    from iam_algorithms.direct import geometry__mesh__inspect  # if python_direct names it\n' +
      '    geometry__mesh__inspect(mesh=mesh)\n' +
      '    library = iam_algorithms.Library()\n' +
      '    library.invoke("<call_kind=invoke catalog id>", **arguments)\n' +
      'Before generating arguments, read iam_algorithm_describe including entry.doc. ' +
      'Frame/unit labels do not transform coordinates; returned geometry may already be in metres. ' +
      'For section modeling: geometry.section.interpolate_contours is direct through ' +
      'iam_algorithms.modeling.interpolate_contours and keeps the INPUT length unit; ' +
      'geometry.surface.reconstruct_contours is an invoke entry called ONCE with every material; ' +
      'it defaults to shared interfaces with atomic refusal; explicit independent mode reports ' +
      'per-material refusals in solids.failures. It takes one int32 material label per ring (nested same-material rings are voids; ' +
      'nested different materials use inner override). ' +
      'geometry.surface.reconstruct_contours_variational is a separate invoke entry for a joint ' +
      '3D variational field solve; pass every material together, resolution, and optionally ' +
      'axial_resolution, smooth_length, bending_weight, prior_weight, solver_tolerance and max_iterations. ' +
      'It always uses shared interfaces, accepts neither interface_mode nor field_smooth_sigma nor ' +
      'require_section_continuity, and refuses atomically on nonconvergence or budget limits. ' +
      'Read solids.diagnostics and solids.smoothing_topology_changes; smoothing can change connectivity. ' +
      'For the complete inspected contour modeling process, prefer the invoke entry ' +
      'geometry.surface.build_contour_model: native preparation, method ordinary/variational, ' +
      'quality_profile balanced/strict, joint contour-preserving simplification, and optional ' +
      'verified single-IAM output_path. Read its doc for sections or input_path/section_groups, ' +
      'versioned defaults and explicit overrides. plan_only=true reports resolved parameters. ' +
      'For variational continuity, variational_trust_length controls distance-score fidelity to the ' +
      'ordinary transported reference: default resolution/32, up to resolution/4. ' +
      'Print model.diagnostics; full replay diagnostics go to output_path+.report.json. ' +
      'For full mine models set this tool timeoutSeconds=3600. Existing meshes can use ' +
      'geometry.surface.simplify_contour_models then geometry.surface.save_contour_model; ' +
      'pass all materials together. Do not recreate these algorithms in Python or load experimental binaries. ' +
      'Preserve ring connectivity, explicit holes and material roles. Do not flatten region sets or ' +
      'retry a geometry refusal with guessed units, increased tolerances or discarded holes. ' +
      'A LARGE RESULT DOES NOT CROSS AS JSON. A section field is one float per node and the ' +
      'call keeps only 256 KiB of stdout (1 MiB total before the child is stopped), so returning ' +
      'the values is not a big payload -- it is a dead call. `ImplicitField.save(path)` writes a ' +
      'compact binary field under $IAX_EXECUTION_WORKSPACE and returns a small ' +
      '`implicit.field_ref` descriptor; `ImplicitField.load(path)` restores it, with size, origin, ' +
      'spacing, metadata and level travelling inside the file. Print the descriptor, not the field. ' +
      'A mesh takes the same route: `Mesh.save(path)` writes float64 vertices and int32 indices and ' +
      'returns a `mesh.triangles_ref`; `library.load_mesh(path)` restores it in the library that ' +
      'will use it. ' +
      'WHEN THE PROGRAM CHANGES A PROJECT, BOTH WRITES ARE ITS OWN: port.commit() publishes the ' +
      'edit as the next revision IN THE OPEN PROJECT only -- it does not write the file -- and ' +
      'port.save(path) is what writes that revision to disk. A program that commits, exits and is ' +
      'followed by a read of the same path sees the revision it opened; that is a missing save, ' +
      'not a failed commit. To leave the edit for review instead, port.delta().save("<name>.iaxd") ' +
      'writes a document and publishes nothing; iam_mine_apply publishes such a document. ' +
      'Those two packages reach the child through PYTHONPATH -- there is nothing to read or ' +
      'point at inside the plugin, so do not go looking for the module on disk. The Mining ' +
      'package was named `iaxmine` before 2026-10-14; a program or attachment that still says ' +
      '`import iaxmine` fails with ModuleNotFoundError and needs that one word changed. ' +
      'A BUILT-IN ALGORITHM REFUSED FOR A MISSING INPUT IS A QUESTION, NOT A CRASH: when a program ' +
      'calls an algorithm without its declared required arguments, the result carries ' +
      '`needs_input: true`, the `algorithm`, and `questions[]` built from the catalog entry. Put ' +
      'them to the user with ask_user_question and re-run with the values. The traceback stays in ' +
      '`stderr`. ' +
      'Print what you want to read -- the result is ' +
      'the program\'s own output, not a parsed value. A program that fails is a successful ' +
      'call whose exit code and traceback are in the result.'
    },
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'The program source.' },
        timeoutSeconds: { type: 'number', description: 'Deadline; the child is killed past it.' },
        workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
      },
      required: ['code'],
      additionalProperties: false,
    },
    output: { schema: objectSchema, render: renderValue },
    presentCall: () => ({ card: 'terminal', title: 'iam_program_run' }),
    presentResult: (_args, result) => {
      const value = result?.value as { stdout?: string; exitCode?: number } | undefined
      return { card: 'terminal', title: 'iam_program_run', output: value?.stdout ?? '', exitCode: value?.exitCode }
    },
    async execute(args, exec) {
      const arguments_ = ['--code', requireString(args, 'code')]
      workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      const timeout = optionalNumber(args, 'timeoutSeconds') ?? config.timeoutSeconds
      if (timeout !== undefined && (timeout <= 0 || timeout > 3600)) throw new Error('timeoutSeconds must be between 0 and 3600')
      if (timeout !== undefined) arguments_.push('--timeout-seconds', String(timeout))
      const outcome = await callBridge('program-run', arguments_, {
        ...config,
        signal: exec.signal,
        // The child gets the same deadline plus a margin, so the bridge can
        // report a timeout as a result instead of being killed itself.
        timeoutMs: timeout ? (timeout + 30) * 1000 : undefined,
      })
      const result = fromBridge(outcome, 'The program')
      return corpusFirst?.() === true ? corpusFirstProgramRun(result, protectedModel) : result
    },
  }
}

export function workflowListTool(config: BridgePluginConfig, probe?: WorkspaceProbe): RawToolDefinition {
  return {
    name: WORKFLOW_LIST,
    description:
      'The workflows available to this session, by name, with what each one answers and which ' +
      'inputs it requires. A workflow is a procedure that was written and confirmed once and is ' +
      'now addressed by name; prefer one over writing the same program again. A fresh workspace ' +
      'lists none: capabilities arrive by freezing a confirmed run under ' +
      '<workspace>/.iax/workflows. Each entry lists `required_inputs` and a `status` ' +
      '(`active` or `draft`); drafts are scaffolds and are listed after active workflows. An ' +
      'input its manifest marks non-inferable is asked for by iam_workflow_run (`needs_input`) ' +
      'before the workflow is started.',
    parameters: {
      type: 'object',
      properties: { workspace: { type: 'string', description: WORKSPACE_DESCRIPTION } },
      additionalProperties: false,
    },
    output: { schema: objectSchema, render: renderValue },
    presentCall: () => ({ card: 'generic', title: 'List workflows' }),
    async execute(args, exec) {
      const arguments_: string[] = []
      workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      return fromBridge(await callBridge('workflow-list', arguments_, { ...config, signal: exec.signal }), 'Listing workflows')
    },
  }
}

function corpusFirstWorkflowRun(raw: ToolValue, protectedModel?: () => boolean): ToolValue {
  if (raw.needs_input === true) {
    return {
      ok: false,
      workflow: raw.workflow,
      needs_input: true,
      questions: raw.questions,
      ...(typeof raw.refused === 'string' ? { refused: raw.refused } : {}),
    }
  }
  if (raw.ok === true) {
    const rawCorpus = asRecord(raw.corpus)
    const corpus = rawCorpus === undefined ? undefined : protectedModel?.() === true
      ? compactCorpus(rawCorpus, PROTECTED_RUN_BYTES) : rawCorpus
    return {
      ok: true,
      workflow: raw.workflow,
      ...(corpus === undefined ? {} : { corpus }),
    }
  }
  return {
    ok: false,
    workflow: raw.workflow,
    refused: 'The workflow could not complete. Check its inputs and local execution details.',
  }
}

export function workflowRunTool(
  config: BridgePluginConfig, probe?: WorkspaceProbe,
  corpusFirst?: () => boolean, protectedModel?: () => boolean,
): RawToolDefinition {
  return {
    name: WORKFLOW_RUN,
    get description() {
      if (corpusFirst?.() === true) return 'Run one active local workflow. Use iam_workflow_list to discover names and required inputs. Ask the user for any business inputs listed in needs_input. The response contains approved counts. Open the local delivery artifacts for details.'
      return 'Run one named workflow and return its report: the per-row results, the refusals with ' +
      'their reasons, and the totals. Call iam_workflow_list first for the name, the status and ' +
      'the inputs it requires. A workflow refuses rather than guesses -- a refusal comes back as ' +
      'a normal result naming what was wrong with the request. A `draft` workflow is refused: ' +
      'it is a scaffold; fill it in and freeze it before it is addressable.\n\n' +
      'A FROZEN CAPABILITY MAY CARRY A REPORT SPECIFICATION in its own directory. The ' +
      'capability\'s SKILL.md lists the `specs` files and says to read them before delivering; ' +
      'read that specification before writing the report or drawing the figures. The workflow ' +
      'result is the source of the numbers; the spec is the source of the form and the ' +
      'conventions the user required. When a workflow returns delivery.passed: false, ' +
      'treat its files as drafts. Use delivery.checks and acceptance.checks to find ' +
      'what needs correction before delivery.\n\n' +
      'A REFUSAL NAMING A MISSING INPUT IS A QUESTION, NOT A DEAD END. Workflows refuse what the ' +
      'project cannot answer -- which metal to report, whether a grade column holds a fraction or ' +
      'a percent -- because guessing there produces a wrong number that looks right. Take the ' +
      'missing input to the user with ask_user_question, and re-run with the answer. Use ' +
      'iam_mine_describe to get the real options first: it names each column\'s field.\n\n' +
      'AN INPUT THE MANIFEST CALLS NON-INFERABLE IS ASKED FOR BEFORE THE WORKFLOW RUNS: the result ' +
      'carries `needs_input: true` and `questions[]` in the manifest\'s own order, each question ' +
      'naming the `parameter` with its `kind`, `means`, `reason`, `suggested` and `choices`. Put ' +
      'them to the user with ask_user_question: one item per question, `id` = `parameter`, ' +
      '`question` = `means` (fold `reason` and `examples` into it when they help), `header` = ' +
      '`kind`, `options` from `choices` with `suggested` first, labelled "(Recommended)". Pass ' +
      'the answers back under those parameter names. `suggested` is the only recommendation the ' +
      'platform has, and the rest is the user\'s to answer -- do not invent either.'
    },
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The workflow name, e.g. orebody-model.' },
        arguments: {
          type: 'object',
          description: 'The run() keywords the workflow\'s manifest declares as inputs.',
          additionalProperties: true,
        },
        workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
      },
      required: ['name'],
      additionalProperties: false,
    },
    output: { schema: objectSchema, render: renderValue },
    presentCall: args => ({ card: 'generic', title: `Workflow: ${(args as { name?: string })?.name ?? ''}` }),
    async execute(args, exec) {
      const arguments_ = ['--name', requireString(args, 'name')]
      workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      const supplied = (args as { arguments?: unknown } | null)?.arguments
      if (supplied !== undefined) {
        if (typeof supplied !== 'object' || supplied === null || Array.isArray(supplied)) {
          throw new Error('"arguments" must be an object of run() keywords')
        }
        arguments_.push('--arguments', JSON.stringify(supplied))
      }
      const result = fromBridge(await callBridge('workflow-run', arguments_, { ...config, signal: exec.signal }), 'The workflow')
      return corpusFirst?.() === true ? corpusFirstWorkflowRun(result, protectedModel) : result
    },
  }
}

export function workflowFreezeTool(config: BridgePluginConfig, probe?: WorkspaceProbe): RawToolDefinition {
  return {
    name: WORKFLOW_FREEZE,
    description:
      'Turn a program that ran and was confirmed into a named workflow, by writing ' +
      '<workspace>/.iax/workflows/<name>/. USE THIS WHEN THE SAME COMPUTATION IS ABOUT TO BE ' +
      'NEEDED A SECOND TIME: it is what makes "do that again" one call instead of regenerating ' +
      'the program. The source is taken from a RECORDED RUN (its id is in the result of ' +
      'iam_program_run) so that what is frozen is the program that actually ran. ' +
      'The manifest is required and is not filled in for you: a workflow has to state what it ' +
      'requires, what it does and what would count as it having gone wrong. When the manifest ' +
      'declares acceptance_checks, they are evaluated against the recorded result and freezing ' +
      'is refused unless all pass; the result and its hash are recorded in the frozen manifest.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The name the catalog will answer to.' },
        run: { type: 'string', description: 'The id of a recorded run, from iam_program_run.' },
        manifest: {
          type: 'object',
          description:
            'title, answers, inputs.required[], steps[] and acceptance[]. Every required input ' +
            'states name, kind, means and refused_when, and may add why_not_inferred (the platform ' +
            'then asks for it before running instead of letting the run fail), choices, suggested, ' +
            'impact, reason and examples -- the last two are what the ask_user_question item is ' +
            'written from. See packages/iax/iam/algorithm-bridge/workflows/Examples/ByProductOre/manifest.json for a filled-in example.',
          additionalProperties: true,
        },
        version: {
          type: 'string',
          description:
            'Semantic version to freeze as (e.g. 1.1.0). Defaults to manifest.version. A version ' +
            'strictly higher than the one already frozen under this name is allowed to replace it; ' +
            'the previous workflow.py and manifest.json are kept under versions/<old>/.',
        },
        result: {
          type: 'string',
          description: 'A result.json inside the workspace whose acceptance_checks all pass. ' +
            'Defaults to result.json in the recorded run directory.',
        },
        confirmed: { type: 'boolean', description: 'True only after the run output and acceptance rules were reviewed and accepted.' },
        workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
      },
      required: ['name', 'run', 'manifest', 'confirmed'],
      additionalProperties: false,
    },
    output: { schema: objectSchema, render: renderValue },
    presentCall: args => ({ card: 'generic', title: `Freeze workflow: ${(args as { name?: string })?.name ?? ''}` }),
    async execute(args, exec) {
      const manifest = (args as { manifest?: unknown } | null)?.manifest
      if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
        throw new Error('"manifest" must be an object')
      }
      const confirmed = (args as { confirmed?: unknown } | null)?.confirmed
      if (confirmed !== true) throw new Error('A workflow can be frozen only after explicit confirmation')
      const arguments_ = [
        '--name', requireString(args, 'name'),
        '--run', requireString(args, 'run'),
        '--manifest', JSON.stringify(manifest),
        '--confirmed',
      ]
      const version = optionalString(args, 'version')
      if (version !== undefined) arguments_.push('--version', version)
      const result = optionalString(args, 'result')
      if (result !== undefined) arguments_.push('--result', result)
      workspaceArgument(arguments_, await workspaceOf(args, config, probe, exec))
      return fromBridge(await callBridge('workflow-freeze', arguments_, { ...config, signal: exec.signal }), 'Freezing the workflow')
    },
  }
}

export const PROJECT_OPERATIONS = ['inventory', 'objects', 'attribute', 'relation', 'distance', 'measure', 'surface-difference', 'section'] as const
type ProjectOperation = typeof PROJECT_OPERATIONS[number]
const projectOperations = new Set<unknown>(PROJECT_OPERATIONS)
const PROJECT_DOCUMENTS = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u
const PROJECT_DOMAINS = new Set(['iam', 'iac', 'iaa', 'drawing', 'modeler'])
const PROJECT_RELATIONS = new Set([
  'coincident', 'contains', 'edge_contact', 'face_contact', 'near', 'penetration', 'point_contact', 'separated', 'undetermined',
])
const PROJECT_FIELD_KEY = /^[a-z][a-z0-9_]{0,31}$/u
const PROJECT_REFERENCE_FIELDS = ['document', 'kind', 'resource', 'revision'] as const
const PROJECT_RESULT_BYTES = 2048
const PROJECT_CURSOR = /^[A-Za-z0-9_-]{1,1024}$/u

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && ![...value].some(character => character.charCodeAt(0) < 32) ? value : undefined
}

function projectReference(value: unknown): ToolValue | undefined {
  const source = asRecord(value)
  if (source === undefined || Object.keys(source).length !== PROJECT_REFERENCE_FIELDS.length
    || Object.keys(source).some(key => !(PROJECT_REFERENCE_FIELDS as readonly string[]).includes(key))) return undefined
  const reference: ToolValue = {}
  for (const key of PROJECT_REFERENCE_FIELDS) {
    const text = boundedString(source[key], 512)
    if (text === undefined) return undefined
    reference[key] = text
  }
  return reference
}

/** Project model-facing query arguments onto the closed field set the local job accepts. */
function projectRequest(args: unknown): ToolValue | undefined {
  const source = asRecord(args)
  if (source === undefined || typeof source.operation !== 'string' || !projectOperations.has(source.operation)) return undefined
  const allowed = new Set(['operation', 'document', 'kind', 'resource', 'revision', 'offset', 'limit', 'cursor', 'left', 'right', 'tolerance_m', 'references', 'origin', 'normal', 'existing', 'design', 'resolution'])
  if (Object.keys(source).some(key => !allowed.has(key))) return undefined
  const request: ToolValue = { operation: source.operation }
  for (const key of ['document', 'kind', 'resource', 'revision']) {
    if (source[key] === undefined) continue
    const text = boundedString(source[key], 512)
    if (text === undefined) return undefined
    request[key] = text
  }
  if (source.offset !== undefined) {
    const value = source.offset
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 10 ** 9) return undefined
    request.offset = value
  }
  if (source.limit !== undefined) {
    const value = source.limit
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 16) return undefined
    request.limit = value
  }
  if (source.cursor !== undefined) {
    const value = source.cursor
    if (typeof value !== 'string' || !PROJECT_CURSOR.test(value)) return undefined
    request.cursor = value
  }
  if (source.tolerance_m !== undefined) {
    const value = source.tolerance_m
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10 ** 9) return undefined
    request.tolerance_m = value
  }
  for (const side of ['left', 'right', 'existing', 'design']) {
    if (source[side] === undefined) continue
    const reference = projectReference(source[side])
    if (reference === undefined) return undefined
    request[side] = reference
  }
  if (source.references !== undefined) {
    if (!Array.isArray(source.references) || source.references.length < 1 || source.references.length > 8) return undefined
    const references: ToolValue[] = []
    for (const item of source.references) {
      const reference = projectReference(item)
      if (reference === undefined) return undefined
      references.push(reference)
    }
    request.references = references
  }
  for (const key of ['origin', 'normal']) {
    if (source[key] === undefined) continue
    const value = source[key]
    if (!Array.isArray(value) || value.length !== 3
      || value.some(item => typeof item !== 'number' || !Number.isFinite(item) || Math.abs(item) > 10 ** 12)) return undefined
    request[key] = [...value]
  }
  if (source.resolution !== undefined) {
    const value = source.resolution
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 8 || value > 128) return undefined
    request.resolution = value
  }
  return request
}

function nonnegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** Validate the exact bounded result shapes a project job may disclose. */
function projectResult(operation: ProjectOperation, raw: Record<string, unknown> | undefined): ToolValue | undefined {
  if (raw === undefined) return undefined
  const status = raw.status
  if (status === 'needs_input' || status === 'failed') {
    return Object.keys(raw).length === 1 ? { status } : undefined
  }
  if (status !== 'complete' && status !== 'partial') return undefined
  const keys = Object.keys(raw).sort()
  const same = (expected: readonly string[]) => keys.length === expected.length
    && expected.every(key => keys.includes(key))
  if (operation === 'inventory') {
    const documents = asRecord(raw.documents)
    const revisions = asRecord(raw.revisions)
    if (status !== 'complete' || !same(['documents', 'revisions', 'status']) || documents === undefined || revisions === undefined) return undefined
    const entries = Object.entries(documents)
    const versions = Object.entries(revisions)
    if (entries.length < 1 || entries.length > 16 || versions.length !== entries.length
      || entries.some(([id, domain]) => !PROJECT_DOCUMENTS.test(id) || typeof domain !== 'string' || !PROJECT_DOMAINS.has(domain)
        || typeof revisions[id] !== 'string' || !/^(?:[0-9]{1,20}|sha256:[0-9a-f]{64})$/u.test(revisions[id] as string))) return undefined
    return { status, documents, revisions }
  }
  if (operation === 'objects') {
    if (status !== 'complete' || !same(['next_cursor', 'next_offset', 'objects', 'status']) || !Array.isArray(raw.objects)) return undefined
    if (raw.objects.length > 16 || raw.objects.some(item => boundedString(item, 200) === undefined
      || item.includes('\\') || item.startsWith('/') || item.includes('..') || /^[a-zA-Z]:/u.test(item))) return undefined
    const next = raw.next_offset
    if (next !== null && (typeof next !== 'number' || !Number.isSafeInteger(next) || next < 0 || next > 10 ** 9)) return undefined
    const cursor = raw.next_cursor
    if (cursor !== null && (typeof cursor !== 'string' || !PROJECT_CURSOR.test(cursor))) return undefined
    return { status, objects: raw.objects, next_offset: next, next_cursor: cursor }
  }
  if (operation === 'attribute') {
    const fields = asRecord(raw.fields)
    if (status !== 'complete' || !same(['fields', 'status']) || fields === undefined) return undefined
    const entries = Object.entries(fields)
    if (entries.length > 16) return undefined
    for (const [key, value] of entries) {
      if (!PROJECT_FIELD_KEY.test(key)) return undefined
      if (typeof value === 'boolean' || nonnegativeNumber(value) || typeof value === 'number') {
        if (typeof value === 'number' && !Number.isFinite(value)) return undefined
        continue
      }
      if (boundedString(value, 80) === undefined) return undefined
    }
    return { status, fields }
  }
  if (operation === 'relation') {
    if (!same(['relation', 'status']) || typeof raw.relation !== 'string' || !PROJECT_RELATIONS.has(raw.relation)) return undefined
    return { status, relation: raw.relation }
  }
  if (operation === 'distance') {
    if (status !== 'complete' || !same(['distance_m', 'intersects', 'status'])
      || !nonnegativeNumber(raw.distance_m) || typeof raw.intersects !== 'boolean') return undefined
    return { status, distance_m: raw.distance_m, intersects: raw.intersects }
  }
  if (operation === 'section') {
    if (!same(['area_m2', 'closed_loops', 'has_intersection', 'length_m', 'loops', 'segments', 'status'])) return undefined
    if (![raw.segments, raw.loops, raw.closed_loops].every(item => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0)) return undefined
    if (!nonnegativeNumber(raw.length_m) || !nonnegativeNumber(raw.area_m2) || typeof raw.has_intersection !== 'boolean') return undefined
    return {
      status, segments: raw.segments, length_m: raw.length_m, loops: raw.loops,
      closed_loops: raw.closed_loops, area_m2: raw.area_m2, has_intersection: raw.has_intersection,
    }
  }
  if (operation === 'surface-difference') {
    if (!same(['coverage_ratio', 'cut_volume_m3', 'fill_volume_m3', 'net_volume_m3', 'overlap_area_m2', 'status'])) return undefined
    if (!nonnegativeNumber(raw.cut_volume_m3) || !nonnegativeNumber(raw.fill_volume_m3)
      || !nonnegativeNumber(raw.overlap_area_m2) || !nonnegativeNumber(raw.coverage_ratio) || raw.coverage_ratio > 1) return undefined
    if (typeof raw.net_volume_m3 !== 'number' || !Number.isFinite(raw.net_volume_m3)) return undefined
    return {
      status, cut_volume_m3: raw.cut_volume_m3, fill_volume_m3: raw.fill_volume_m3, net_volume_m3: raw.net_volume_m3,
      overlap_area_m2: raw.overlap_area_m2, coverage_ratio: raw.coverage_ratio,
    }
  }
  if (!same(['area_m2', 'status']) && !same(['area_m2', 'status', 'volume_m3'])) return undefined
  if (!nonnegativeNumber(raw.area_m2)) return undefined
  if ('volume_m3' in raw && !nonnegativeNumber(raw.volume_m3)) return undefined
  return { status, area_m2: raw.area_m2, ...('volume_m3' in raw ? { volume_m3: raw.volume_m3 } : {}) }
}

/**
 * Run one authorized local project query for a model call.
 * @param config - Bridge deployment configuration.
 * @param probe - Resolve the invoking Session's workspace.
 * @param protectedModel - Whether workspace access must be bound to the calling Session.
 * @returns A runner returning only bounded approved facts and a local run ID.
 */
export function createProjectJobRunner(config: BridgePluginConfig, probe: WorkspaceProbe, protectedModel?: () => boolean) {
  return async (request: unknown, exec: ToolExec): Promise<ToolValue> => {
    const arguments_ = projectRequest(request)
    if (arguments_ === undefined) return { status: 'needs_input' }
    const operation = arguments_.operation as ProjectOperation
    try {
      const workspace = (await probe(exec)) ?? (protectedModel?.() === true ? undefined : config.workspace)
      if (workspace === undefined) return { status: 'unavailable' }
      exec.signal.throwIfAborted()
      const runId = randomUUID()
      const { providers: _providers, userImplementations: _implementations, ...localConfig } = config
      const result = await callBridge('project-job', [
        '--workspace', workspace, '--operation', operation, '--arguments', JSON.stringify(arguments_), '--run-id', runId,
      ], {
        ...localConfig, allowUnsafeExecution: false, signal: exec.signal,
        timeoutMs: (config.timeoutSeconds ?? 300) * 1000,
      })
      exec.signal.throwIfAborted()
      const projected = projectResult(operation, result.value)
      if (projected === undefined) return { status: 'unavailable' }
      if (projected.status !== 'complete' && projected.status !== 'partial') return projected
      const bounded = { ...projected, run_id: runId }
      return Buffer.byteLength(JSON.stringify(bounded)) <= PROJECT_RESULT_BYTES ? bounded : { status: 'unavailable' }
    } catch (error) {
      if (exec.signal.aborted) throw error
      return { status: 'unavailable' }
    }
  }
}

/**
 * Declare the model-facing local cross-domain project tool.
 * @param runJob - The calling plugin's local project job runner.
 * @returns The definition registered as `iax_project_run`.
 */
export function projectJobTool(runJob: ReturnType<typeof createProjectJobRunner>): RawToolDefinition {
  const referenceSchema = {
    type: 'object', additionalProperties: false,
    properties: { document: { type: 'string' }, kind: { type: 'string' }, resource: { type: 'string' }, revision: { type: 'string' } },
    required: [...PROJECT_REFERENCE_FIELDS],
  }
  return {
    name: 'iax_project_run',
    description: 'Run a read-only query against the prepared local project authorization: list authorized documents or objects (including paged Drawing entities), read bounded scalar attributes, classify two-object relations, measure minimum distance, area or volume, compare two surfaces, or summarize a multi-object section. Only approved facts return; geometry and paths stay local.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        operation: { type: 'string', enum: [...PROJECT_OPERATIONS] },
        document: { type: 'string' }, kind: { type: 'string' }, resource: { type: 'string' }, revision: { type: 'string' },
        offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 16 },
        cursor: { type: 'string', maxLength: 1024 },
        left: referenceSchema, right: referenceSchema, existing: referenceSchema, design: referenceSchema,
        references: { type: 'array', minItems: 1, maxItems: 8, items: referenceSchema },
        origin: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
        normal: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
        resolution: { type: 'integer', minimum: 8, maximum: 128 },
        tolerance_m: { type: 'number', minimum: 0 },
      },
      required: ['operation'],
    },
    output: { schema: objectSchema, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => runJob(args, exec),
  }
}
