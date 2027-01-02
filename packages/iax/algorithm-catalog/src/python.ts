/**
 * The Python child behind a domain algorithm bridge: the nanobind package
 * discovers and invokes the C/C++ algorithms, and this module owns the process
 * protocol, timeout, cancellation and error classification.
 * @module
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { ToolArgsError, validateJsonSchemaValue, type JsonSchemaNode, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { IaxAlgorithmDomain } from './router.js'

const here = dirname(fileURLToPath(import.meta.url))
/** This package's own directory; the Python bridge sits beside lib/. */
const packageRoot = resolve(here, '..')

/** How much of the bridge's stderr is kept when it fails. */
const DIAGNOSTIC_LIMIT_BYTES = 32768
const DEFAULT_TIMEOUT_MS = 60_000
const MAX_INPUT_BYTES = 1024 * 1024
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024

/** One domain Python package and its error class. */
export type AlgorithmDomain = 'iaa' | 'iac'

/** What one bridge process needs to start. */
export interface PythonBridgeConfig {
  /** `iaa` or `iac`; selects the Python module and the package-dir variable. */
  domain: AlgorithmDomain
  /** Explicit interpreter. Defaults to $IAX_PYTHON, then python/python3. */
  python?: string
  /** Extra PYTHONPATH directories. */
  pythonPath?: string[]
  /** Directory containing `iaa_algorithms`/`iac_algorithms`. */
  packageDir?: string
  /** Provider libraries to load, absolute paths; sets the domain's providers env. */
  providers?: string[]
  /** Algorithm id -> provider/implementation selected ahead of the native one. */
  userImplementations?: Record<string, string>
  /** Per-call deadline; defaults to 60000. */
  timeoutMs?: number
  /**
   * Preserve a 64-bit numeric `revision` as the JSON source string, as the
   * Civil fixed tools do. Leave it off when the operation schema declares
   * `revision` as an integer.
   */
  reviveRevision?: boolean
}

/** One entry the nanobind package advertises in its catalog. */
export interface CatalogEntry {
  /** Stable algorithm id, such as `iaa.project.describe`. */
  id: string
  /** The fixed operation this entry runs, such as `describe`. */
  operation?: string
  title?: string
  summary?: string
  route?: string
  /** The declared route: `direct` (the default) or `invoke`. */
  call_kind?: string
  /** The generated direct function's module path when call_kind is direct. */
  python_direct?: string
  /** Every other package field is preserved in the describe result. */
  [key: string]: unknown
}

/** One package catalog: its entries and the build versions they came from. */
export interface PythonCatalog {
  entries: CatalogEntry[]
  catalogVersion?: number
  algorithmVersion?: number
  abiVersion?: number
}

/** The argument and result schemas of one catalogued operation. */
export interface CatalogSchemas {
  arguments?: JsonSchemaNode
  result?: JsonSchemaNode
  /** Refusal with a local analysis alternative for a result reserved for local callers. */
  localOnly?: string
}

/** The package-dir variable each domain reads. */
const PACKAGE_DIR_ENV: Readonly<Record<AlgorithmDomain, string>> = {
  iaa: 'IAA_PYTHON_PACKAGE_DIR',
  iac: 'IAC_PYTHON_PACKAGE_DIR',
}

const PROVIDERS_ENV: Readonly<Record<AlgorithmDomain, string>> = {
  iaa: 'IAA_ALGORITHM_PROVIDERS',
  iac: 'IAC_ALGORITHM_PROVIDERS',
}

const USER_IMPLEMENTATIONS_ENV: Readonly<Record<AlgorithmDomain, string>> = {
  iaa: 'IAA_ALGORITHM_USER_IMPLEMENTATIONS',
  iac: 'IAC_ALGORITHM_USER_IMPLEMENTATIONS',
}

/** The interpreter this bridge starts. */
function pythonExecutable(bridge: PythonBridgeConfig): string {
  return bridge.python || process.env.IAX_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
}

/**
 * The bridge script, which must exist or nothing in this package can answer.
 *
 * `IAX_ALGORITHM_CATALOG_SCRIPT` names the copy a packaged Desktop carries
 * outside `app.asar`: Python cannot read an asar archive.
 */
function bridgeScript(): string {
  const script = process.env.IAX_ALGORITHM_CATALOG_SCRIPT ?? join(packageRoot, 'python', 'bridge.py')
  if (!existsSync(script)) {
    throw new HarnessError(`the algorithm catalog bridge is missing at ${script}; the package is incomplete`, 'ALGORITHM_BRIDGE_MISSING')
  }
  return script
}

/** One request the serve process answers. */
type BridgeRequest =
  | { method: 'catalog' }
  | { method: 'invoke'; id: string; arguments: Record<string, unknown> }
  | { method: 'handle'; action: 'open' | 'close' | 'document'; path?: string; document?: unknown; handle?: string }

/** A live Python process that keeps project handles between calls. */
export interface AlgorithmSession {
  /** Read the package catalog through the live process. */
  catalog(signal: AbortSignal): Promise<unknown>
  /** Invoke one id; a `$handle` key names an open project handle. */
  invoke(id: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  /** Open, close or read a project handle. */
  handle(action: 'open' | 'close' | 'document', payload: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  /** Stop the child and reject anything in flight. */
  dispose(): void
}

/** One request waiting for the serve process. */
interface Pending {
  readonly line: string
  readonly signal: AbortSignal
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  onAbort: () => void
  timer: ReturnType<typeof setTimeout> | undefined
}

/** The environment the serve process starts with. */
function bridgeEnvironment(bridge: PythonBridgeConfig, executable: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: 'utf-8' }
  if (bridge.packageDir !== undefined) environment[PACKAGE_DIR_ENV[bridge.domain]] = bridge.packageDir
  if (bridge.providers !== undefined && bridge.providers.length > 0) {
    environment[PROVIDERS_ENV[bridge.domain]] = bridge.providers.join(process.platform === 'win32' ? ';' : ':')
  }
  if (bridge.userImplementations !== undefined && Object.keys(bridge.userImplementations).length > 0) {
    environment[USER_IMPLEMENTATIONS_ENV[bridge.domain]] = Object.entries(bridge.userImplementations)
      .map(([id, implementation]) => `${id}=${implementation}`).join(';')
  }
  const extra = bridge.pythonPath ?? []
  if (extra.length > 0) {
    environment.PYTHONPATH = [...extra, environment.PYTHONPATH ?? ''].filter(Boolean)
      .join(process.platform === 'win32' ? ';' : ':')
  }
  // The nanobind extension loads the IAX engine DLLs. A deployment names their
  // directory with IAX_NATIVE_DIR; an absolute interpreter also needs its own
  // directory on PATH for the MinGW runtime DLLs beside it.
  const pathKey = Object.keys(environment).find(name => name.toLowerCase() === 'path') ?? 'PATH'
  const prepend = [
    process.env.IAX_NATIVE_DIR,
    isAbsolute(executable) ? dirname(executable) : undefined,
  ].filter((value): value is string => value !== undefined && value !== '')
  if (prepend.length > 0) {
    environment[pathKey] = [...prepend, environment[pathKey]].filter(Boolean).join(delimiter)
  }
  return environment
}

/**
 * One serve process, one request at a time.
 *
 * The process is started lazily and stays alive because a native project
 * handle is only meaningful in the process that opened it. Requests queue;
 * a timeout or abort kills the process (the native call may be stuck). The
 * confirmed handles are remembered by their open request and replayed into
 * the next process, so a restarted bridge keeps them as long as the source
 * still exists.
 */
class ProcessSession implements AlgorithmSession {
  private readonly bridge: PythonBridgeConfig
  private child: ChildProcess | undefined
  private buffer = ''
  private stderr = ''
  private current: Pending | undefined
  private readonly queue: Pending[] = []
  private readonly handles = new Map<string, { payload: Record<string, unknown>; confirmed: boolean }>()
  private replayIds: string[] = []
  private nextHandle = 1
  private disposed = false

  constructor(bridge: PythonBridgeConfig) {
    this.bridge = bridge
  }

  catalog(signal: AbortSignal): Promise<unknown> {
    return this.request({ method: 'catalog' }, signal)
  }

  invoke(id: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    return this.request({ method: 'invoke', id, arguments: args }, signal)
  }

  handle(action: 'open' | 'close' | 'document', payload: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (action !== 'open') {
      const id = payload.handle
      if (typeof id !== 'string' || id.length === 0) return Promise.reject(new ToolArgsError([`${action} needs a handle ID.`]))
      const value = this.request({ method: 'handle', action, handle: id }, signal)
      return action === 'close'
        ? value.then((result) => { this.handles.delete(id); return result })
        : value
    }
    // The id is assigned here, not in the child, so a replay can keep the same
    // name across a restart.
    const id = `h${this.nextHandle++}`
    const entry = { payload, confirmed: false }
    this.handles.set(id, entry)
    return this.request({ method: 'handle', action: 'open', handle: id, ...payload }, signal).then(
      (value) => { entry.confirmed = true; return value },
      (error: unknown) => { this.handles.delete(id); throw error },
    )
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.failCurrent(new HarnessError('The algorithm bridge was closed.', 'ALGORITHM_BRIDGE_CANCELLED'))
    for (const pending of this.queue.splice(0)) {
      pending.reject(new HarnessError('The algorithm bridge was closed.', 'ALGORITHM_BRIDGE_CANCELLED'))
    }
  }

  private request(request: BridgeRequest, signal: AbortSignal): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(new HarnessError('The algorithm bridge is closed.', 'ALGORITHM_BRIDGE_CANCELLED'))
    }
    if (signal.aborted) {
      return Promise.reject(new HarnessError('The algorithm bridge call was cancelled.', 'ALGORITHM_BRIDGE_CANCELLED'))
    }
    const line = JSON.stringify(request)
    if (Buffer.byteLength(line) > MAX_INPUT_BYTES) {
      return Promise.reject(new ToolArgsError([`Request exceeds ${MAX_INPUT_BYTES} bytes.`]))
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ line, signal, resolve, reject, onAbort: () => {}, timer: undefined })
      this.pump()
    })
  }

  private pump(): void {
    if (this.current !== undefined || this.disposed || this.queue.length === 0) return
    const pending = this.queue.shift()
    if (pending === undefined) return
    if (pending.signal.aborted) {
      pending.reject(new HarnessError('The algorithm bridge call was cancelled.', 'ALGORITHM_BRIDGE_CANCELLED'))
      this.pump()
      return
    }
    let child: ChildProcess
    try {
      child = this.ensureChild()
    } catch (error) {
      pending.reject(error as Error)
      this.pump()
      return
    }
    this.current = pending
    pending.onAbort = () => {
      this.failCurrent(new HarnessError('The algorithm bridge call was cancelled.', 'ALGORITHM_BRIDGE_CANCELLED'))
    }
    pending.signal.addEventListener('abort', pending.onAbort, { once: true })
    pending.timer = setTimeout(() => {
      const seconds = (this.bridge.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000
      this.failCurrent(new HarnessError(`The algorithm bridge did not finish in ${seconds} seconds.`, 'ALGORITHM_BRIDGE_TIMEOUT'))
    }, this.bridge.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    child.stdin?.write(pending.line + '\n')
  }

  /** Reject the in-flight request and stop the process, then drain the queue. */
  private failCurrent(error: Error): void {
    const pending = this.current
    this.current = undefined
    if (pending !== undefined) {
      if (pending.timer !== undefined) clearTimeout(pending.timer)
      pending.signal.removeEventListener('abort', pending.onAbort)
      pending.reject(error)
    }
    this.stopChild()
    this.pump()
  }

  private stopChild(): void {
    const child = this.child
    this.child = undefined
    this.buffer = ''
    this.replayIds = []
    if (child !== undefined) {
      try { child.kill() } catch (_error) { /* Already gone. */ }
    }
  }

  private ensureChild(): ChildProcess {
    if (this.child !== undefined) return this.child
    const executable = pythonExecutable(this.bridge)
    const script = bridgeScript()
    const child = spawn(
      executable,
      ['-X', 'utf8', script, 'serve', '--domain', this.bridge.domain],
      { env: bridgeEnvironment(this.bridge, executable), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    )
    this.child = child
    this.buffer = ''
    this.stderr = ''
    // The child can fail before it reads a request; an unhandled EPIPE on
    // stdin would otherwise become a process-level error.
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { this.onData(chunk) })
    child.stderr.on('data', (chunk: Buffer | string) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-DIAGNOSTIC_LIMIT_BYTES)
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (this.child !== child) return
      this.child = undefined
      this.buffer = ''
      this.failCurrent(new HarnessError(
        `${executable} could not start the algorithm bridge: ${error.code ?? ''} ${error.message}`.trim(),
        'ALGORITHM_BRIDGE_FAILED',
        { cause: error },
      ))
    })
    child.on('close', () => {
      if (this.child !== child) return
      this.child = undefined
      const diagnostic = this.stderr.trim() || 'no diagnostic'
      this.failCurrent(new HarnessError(
        `The algorithm bridge stopped unexpectedly: ${diagnostic}`,
        'ALGORITHM_BRIDGE_FAILED',
      ))
    })
    // Confirm the handles into the new process before the request that
    // triggered the spawn; each open answers before the request's response.
    this.replayIds = [...this.handles.entries()]
      .filter(([, entry]) => entry.confirmed)
      .map(([id]) => id)
    for (const id of this.replayIds) {
      const entry = this.handles.get(id)
      if (entry === undefined) continue
      child.stdin.write(JSON.stringify({ method: 'handle', action: 'open', handle: id, ...entry.payload }) + '\n')
    }
    return child
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    if (this.buffer.length > MAX_OUTPUT_BYTES) {
      this.failCurrent(new HarnessError(
        `The algorithm bridge answered with more than ${MAX_OUTPUT_BYTES} bytes.`,
        'ALGORITHM_BRIDGE_TOO_LARGE',
      ))
      return
    }
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      newline = this.buffer.indexOf('\n')
      if (line !== '') this.onResponse(line)
    }
  }

  private onResponse(line: string): void {
    let response: { ok?: unknown; value?: unknown; status?: unknown; error?: unknown }
    const reviver = this.bridge.reviveRevision === true
      ? (key: string, value: unknown, context?: { source: string }) => (
        key === 'revision' && typeof value === 'number' ? context?.source : value
      )
      : undefined
    try {
      response = JSON.parse(line, reviver) as typeof response
    } catch (cause) {
      this.failCurrent(new HarnessError('The algorithm bridge returned invalid JSON.', 'ALGORITHM_BRIDGE_INVALID_RESPONSE', { cause }))
      return
    }
    // Replayed opens answer before the request that triggered the restart.
    if (this.replayIds.length > 0) {
      const id = this.replayIds.shift()
      if (id !== undefined && response.ok !== true) this.handles.delete(id)
      return
    }
    const pending = this.current
    if (pending === undefined) return
    this.current = undefined
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pending.signal.removeEventListener('abort', pending.onAbort)
    if (response.ok === true) {
      pending.resolve(response.value)
    } else if (response.status === 1) {
      pending.reject(new ToolArgsError([typeof response.error === 'string' ? response.error : 'The algorithm request was invalid.']))
    } else {
      pending.reject(new HarnessError(
        `The algorithm bridge failed: ${typeof response.error === 'string' ? response.error : 'no diagnostic'}`,
        'ALGORITHM_BRIDGE_FAILED',
      ))
    }
    this.pump()
  }
}

/**
 * Start (lazily) one serve process for a domain bridge.
 * @param bridge - the domain package and interpreter.
 * @returns the session the catalog tools use.
 */
export function createAlgorithmSession(bridge: PythonBridgeConfig): AlgorithmSession {
  return new ProcessSession(bridge)
}

/**
 * Read one domain package's compiled catalog.
 * @param session - the live domain process.
 * @param signal - caller cancellation.
 * @returns the package's catalog entries and build versions.
 */
export async function readPythonCatalog(
  session: AlgorithmSession,
  signal: AbortSignal,
): Promise<PythonCatalog> {
  return parseCatalog(await session.catalog(signal))
}

/** Validate one catalog document and name its build versions. */
function parseCatalog(value: unknown): PythonCatalog {
  const document = (value !== null && typeof value === 'object' ? value : {}) as {
    algorithms?: unknown
    catalog_version?: unknown
    algorithm_version?: unknown
    abi_version?: unknown
  }
  const algorithms = document.algorithms
  if (!Array.isArray(algorithms)) {
    throw new HarnessError('The algorithm bridge returned a catalog without an algorithms array.', 'ALGORITHM_BRIDGE_INVALID_RESPONSE')
  }
  const entries = algorithms.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || typeof (entry as { id?: unknown }).id !== 'string') {
      throw new HarnessError(`The algorithm catalog entry ${String(index)} has no string id.`, 'ALGORITHM_BRIDGE_INVALID_RESPONSE')
    }
    return entry as CatalogEntry
  })
  return {
    entries,
    ...(typeof document.catalog_version === 'number' ? { catalogVersion: document.catalog_version } : {}),
    ...(typeof document.algorithm_version === 'number' ? { algorithmVersion: document.algorithm_version } : {}),
    ...(typeof document.abi_version === 'number' ? { abiVersion: document.abi_version } : {}),
  }
}

/**
 * Invoke one algorithm id in the domain package.
 * @param session - the live domain process.
 * @param id - the stable catalog id.
 * @param args - the operation argument object.
 * @param signal - caller cancellation.
 * @param resultSchema - the fixed operation's result schema, when known.
 * @returns the package's result object.
 */
export async function runPythonAlgorithm(
  session: AlgorithmSession,
  id: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  resultSchema?: JsonSchemaNode,
): Promise<unknown> {
  const value = await session.invoke(id, args, signal)
  // A refusal is a fact about the call, not a result: a status-2 package
  // refusal, or a handle that is closed or does not support the operation.
  // The bridge emits it as a value so the model can read it and adjust.
  if (value !== null && typeof value === 'object') {
    const answer = value as Record<string, unknown>
    if (answer.ok === false
        && (answer.status === 2 || Object.hasOwn(answer, 'refused') || Object.hasOwn(answer, 'needs_input'))) {
      return value
    }
  }
  if (resultSchema !== undefined) {
    const violations = validateJsonSchemaValue(resultSchema, value, 'result')
    if (violations.length > 0) {
      throw new HarnessError(`The algorithm package returned an invalid result for ${id}.`, 'ALGORITHM_BRIDGE_INVALID_RESPONSE')
    }
  }
  return value
}

/**
 * Find one id in the catalog, validate its arguments, invoke it, and validate
 * the result. The bridge packages call this from their `run` tool.
 *
 * A top-level `$handle` names an open project handle: the snapshot supplies the
 * operation's project input, so the missing-input and fixed-schema checks do
 * not apply — the native handle method validates the remaining arguments.
 * @param session - the live domain process.
 * @param id - the stable catalog id.
 * @param args - the operation argument object.
 * @param exec - caller cancellation and Agent context for local-only operations.
 * @param schemasOf - the fixed operation's schema lookup.
 * @param searchTool - the search tool name, for an unknown-id message.
 * @param sharedMetrics - when supplied, only operations in this map run and only these metrics leave the process.
 * @returns the package's result object.
 */
export async function runCatalogAlgorithm(
  session: AlgorithmSession,
  id: string,
  args: Record<string, unknown>,
  exec: Pick<ToolRunContext, 'signal' | 'agent'>,
  schemasOf: (entry: CatalogEntry) => CatalogSchemas | undefined,
  searchTool: string,
  sharedMetrics?: ReadonlyMap<string, readonly string[]>,
): Promise<unknown> {
  const { agent, signal } = exec
  const catalog = await readPythonCatalog(session, signal)
  const entry = catalog.entries.find(candidate => candidate.id === id)
  if (entry === undefined) {
    return {
      ok: false,
      algorithm: id,
      refused: `Unknown algorithm id ${JSON.stringify(id)}. Call ${searchTool} to list ids.`,
    }
  }
  const schemas = schemasOf(entry)
  if (agent !== undefined && schemas?.localOnly !== undefined) {
    throw new HarnessError(schemas.localOnly, 'IAX_MODEL_DATA_BLOCKED')
  }
  const fields = entry.operation === undefined ? undefined : sharedMetrics?.get(entry.operation)
  if (sharedMetrics !== undefined && fields === undefined) {
    return { ok: false, refused: 'Use iax_algorithm_search for operations with a model-visible measurement summary.' }
  }
  if (Object.hasOwn(args, '$handle')) {
    if (fields !== undefined) throw new ToolArgsError(['Pass project_path for a shared algorithm.'])
    if (typeof args.$handle !== 'string' || args.$handle.length === 0) {
      throw new ToolArgsError(['$handle must be a handle id returned by the handle tool.'])
    }
  } else {
    const missing = missingInputs(entry, args)
    if (missing.length > 0) {
      return {
        ok: false,
        algorithm: id,
        needs_input: true,
        questions: inputQuestions(entry, missing),
        refused: `missing required inputs: ${missing.join(', ')}`,
      }
    }
    if (schemas?.arguments !== undefined) {
      const violations = validateJsonSchemaValue(schemas.arguments, args, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
    }
  }
  if (fields === undefined) return runPythonAlgorithm(session, id, args, signal, schemas?.result)
  const project = await resolveSessionProject(agent?.session.header.cwd, args.project_path)
  const value = await runPythonAlgorithm(session, id, { ...args, project_path: project }, signal, schemas?.result)
  return sharedMeasurement(id, fields, value)
}

/**
 * Resolve an existing project file within the Session's canonical workspace.
 * @param workspace - The Session workspace recorded in its header.
 * @param path - The caller's project path, relative to the workspace or absolute.
 * @returns The canonical project path inside the canonical workspace.
 */
export async function resolveSessionProject(workspace: string | undefined, path: unknown): Promise<string> {
  const refusal = 'Choose a local project file inside this Session workspace.'
  if (typeof path !== 'string' || workspace === undefined) throw new ToolArgsError([refusal])
  try {
    const root = await realpath(workspace)
    const file = await realpath(resolve(root, path))
    const inside = relative(root, file)
    if (inside !== '' && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) && (await stat(file)).isFile()) return file
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error)) throw error
  }
  throw new ToolArgsError([refusal])
}

const projectExtensions = new Map<string, IaxAlgorithmDomain>([
  ['.iam', 'iam'], ['.iamh', 'iam'], ['.iac', 'iac'], ['.iach', 'iac'], ['.iaa', 'iaa'], ['.iaah', 'iaa'],
])

/**
 * Identify the platform that opens a canonical project file.
 * @param project - Canonical project path.
 * @returns Its domain, or undefined for an unsupported extension.
 */
export function projectDomain(project: string): IaxAlgorithmDomain | undefined {
  return projectExtensions.get(extname(project).toLowerCase())
}

function sharedMeasurement(id: string, fields: readonly string[], value: unknown): object {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HarnessError('The local algorithm returned no measurement object.', 'ALGORITHM_BRIDGE_INVALID_RESPONSE')
  }
  const result = value as Record<string, unknown>
  if (result.ok === false) return { ok: false, refused: 'The local algorithm refused the request. Check the project and the described inputs.' }
  const metrics: Record<string, number> = {}
  for (const path of fields) {
    const item = path.split('.').reduce<unknown>((parent, key) => {
      if (parent === null || typeof parent !== 'object' || Array.isArray(parent) || !Object.hasOwn(parent, key)) return undefined
      return (parent as Record<string, unknown>)[key]
    }, result)
    if (typeof item === 'number' && Number.isFinite(item)) metrics[path] = item
  }
  if (Object.keys(metrics).length === 0) {
    throw new HarnessError('The local algorithm returned none of its approved measurements.', 'ALGORITHM_BRIDGE_INVALID_RESPONSE')
  }
  return {
    ok: true,
    corpus: { schema: 'iax.model-corpus/1', source: { kind: 'algorithm', id }, summary: 'Local measurement completed.', metrics },
  }
}

/** Required catalog inputs absent from the supplied argument object. */
function missingInputs(entry: CatalogEntry, args: Record<string, unknown>): string[] {
  if (!Array.isArray(entry.inputs)) return []
  return entry.inputs.flatMap((input) => {
    if (input === null || typeof input !== 'object') return []
    const name = (input as { name?: unknown }).name
    if (typeof name !== 'string' || (input as { required?: unknown }).required === false) return []
    return Object.hasOwn(args, name) ? [] : [name]
  })
}

/**
 * The missing inputs as questions a caller can put to a user.
 * The declaration's own type and description are copied; `suggested` and
 * `choices` are always present so a renderer can tell "nothing recommended"
 * from a field the bridge forgot.
 */
function inputQuestions(
  entry: CatalogEntry,
  missing: readonly string[],
): Array<Record<string, unknown>> {
  if (!Array.isArray(entry.inputs)) return []
  const wanted = new Set(missing)
  return entry.inputs.flatMap((input) => {
    if (input === null || typeof input !== 'object') return []
    const name = (input as { name?: unknown }).name
    if (typeof name !== 'string' || !wanted.has(name)) return []
    const type = (input as { type?: unknown }).type
    const description = (input as { description?: unknown }).description
    return [{
      parameter: name,
      ...(typeof type === 'string' ? { kind: type } : {}),
      ...(typeof description === 'string' ? { means: description } : {}),
      suggested: null,
      choices: [],
    }]
  })
}
