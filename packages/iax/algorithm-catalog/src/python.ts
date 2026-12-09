/**
 * The Python child behind a domain algorithm bridge: the nanobind package
 * discovers and invokes the C/C++ algorithms, and this module owns the process
 * protocol, timeout, cancellation and error classification.
 * @module
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { ToolArgsError, validateJsonSchemaValue, type JsonSchemaNode } from '@deepseek-ai/dsh-tools'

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

/** Payload one invoke sends on stdin. */
interface InvokePayload {
  id: string
  arguments: Record<string, unknown>
}

/**
 * Run one bridge verb and return its parsed JSON.
 *
 * Exit 2 and 3 are the package rejecting the request or refusing the data; an
 * invoke turns them into ToolArgsError so the model can read the reason. A
 * catalog request has no model arguments, so its failure is always a
 * HarnessError.
 */
function callBridge(
  bridge: PythonBridgeConfig,
  verb: 'catalog' | 'invoke',
  payload: InvokePayload | undefined,
  signal: AbortSignal,
  argumentErrors: boolean,
): Promise<unknown> {
  const executable = pythonExecutable(bridge)
  const script = bridgeScript()
  const args = ['-X', 'utf8', script, verb, '--domain', bridge.domain]
  let stdin = ''
  if (payload !== undefined) {
    args.push('--id', payload.id)
    stdin = JSON.stringify({ arguments: payload.arguments })
    if (Buffer.byteLength(stdin) > MAX_INPUT_BYTES) {
      return Promise.reject(new ToolArgsError([`Request exceeds ${MAX_INPUT_BYTES} bytes.`]))
    }
  }
  const environment: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: 'utf-8' }
  if (bridge.packageDir !== undefined) environment[PACKAGE_DIR_ENV[bridge.domain]] = bridge.packageDir
  if (bridge.providers !== undefined && bridge.providers.length > 0) {
    environment[PROVIDERS_ENV[bridge.domain]] = bridge.providers.join(process.platform === 'win32' ? ';' : ':')
  }
  if (bridge.userImplementations !== undefined && Object.keys(bridge.userImplementations).length > 0) {
    environment[USER_IMPLEMENTATIONS_ENV[bridge.domain]] = JSON.stringify(bridge.userImplementations)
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
  const timeout = bridge.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const reviver = bridge.reviveRevision === true
    ? (key: string, value: unknown, context?: { source: string }) => (
      key === 'revision' && typeof value === 'number' ? context?.source : value
    )
    : undefined

  return new Promise((resolveCall, reject) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let oversized = false
    const child = spawn(executable, args, { env: environment, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    // The child can fail before it reads the request; an unhandled EPIPE on
    // stdin would otherwise become a process-level error.
    child.stdin.on('error', () => {})
    const out: Buffer[] = []
    const err: Buffer[] = []
    let received = 0
    const stop = () => {
      if (settled) return
      try { child.kill() } catch { /* Already gone. */ }
    }
    const onAbort = () => {
      aborted = true
      stop()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, timeout)
    const collect = (target: Buffer[], chunk: Buffer) => {
      received += chunk.length
      if (received > MAX_OUTPUT_BYTES) {
        oversized = true
        stop()
        return
      }
      target.push(chunk)
    }
    child.stdout.on('data', (chunk: Buffer) => collect(out, chunk))
    child.stderr.on('data', (chunk: Buffer) => collect(err, chunk))
    child.on('error', (error: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(new HarnessError(
        `${executable} could not start the algorithm bridge: ${(error as NodeJS.ErrnoException).code ?? ''} ${error.message}`.trim(),
        'ALGORITHM_BRIDGE_FAILED',
        { cause: error },
      ))
    })
    child.on('close', (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      const stderr = Buffer.concat(err).toString('utf8').slice(0, DIAGNOSTIC_LIMIT_BYTES)
      if (aborted) {
        reject(new HarnessError('The algorithm bridge call was cancelled.', 'ALGORITHM_BRIDGE_CANCELLED'))
        return
      }
      if (timedOut) {
        reject(new HarnessError(`The algorithm bridge did not finish in ${timeout / 1000} seconds.`, 'ALGORITHM_BRIDGE_TIMEOUT'))
        return
      }
      if (oversized) {
        reject(new HarnessError(`The algorithm bridge answered with more than ${MAX_OUTPUT_BYTES} bytes.`, 'ALGORITHM_BRIDGE_TOO_LARGE'))
        return
      }
      if ((code === 2 || code === 3) && argumentErrors) {
        reject(new ToolArgsError([stderr.trim() || 'The algorithm request was invalid.']))
        return
      }
      if (code !== 0) {
        reject(new HarnessError(
          `The algorithm bridge failed (exit ${String(code)}): ${stderr.trim() || 'no diagnostic'}`,
          'ALGORITHM_BRIDGE_FAILED',
        ))
        return
      }
      const stdout = Buffer.concat(out).toString('utf8')
      if (stdout.trim() === '') {
        reject(new HarnessError('The algorithm bridge returned no JSON response.', 'ALGORITHM_BRIDGE_INVALID_RESPONSE'))
        return
      }
      try {
        resolveCall(JSON.parse(stdout, reviver))
      } catch (cause) {
        reject(new HarnessError('The algorithm bridge returned invalid JSON.', 'ALGORITHM_BRIDGE_INVALID_RESPONSE', { cause }))
      }
    })
    child.stdin.end(stdin)
  })
}

/**
 * Read one domain package's compiled catalog.
 * @param bridge - the domain package and interpreter.
 * @param signal - caller cancellation, forwarded to the child process.
 * @returns the package's catalog entries and build versions.
 */
export async function readPythonCatalog(
  bridge: PythonBridgeConfig,
  signal: AbortSignal,
): Promise<PythonCatalog> {
  const value = await callBridge(bridge, 'catalog', undefined, signal, false)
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
 * @param bridge - the domain package and interpreter.
 * @param id - the stable catalog id.
 * @param args - the operation argument object.
 * @param signal - caller cancellation, forwarded to the child process.
 * @param resultSchema - the fixed operation's result schema, when known.
 * @returns the package's result object.
 */
export async function runPythonAlgorithm(
  bridge: PythonBridgeConfig,
  id: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  resultSchema?: JsonSchemaNode,
): Promise<unknown> {
  const value = await callBridge(bridge, 'invoke', { id, arguments: args }, signal, true)
  // A status-3 refusal is a fact about the data, not a failed call; the bridge
  // emits it as a value so the model can read it and adjust.
  if (value !== null && typeof value === 'object' && (value as { status?: unknown }).status === 3) {
    return value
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
 * @param bridge - the domain package and interpreter.
 * @param id - the stable catalog id.
 * @param args - the operation argument object.
 * @param signal - caller cancellation.
 * @param schemasOf - the fixed operation's schema lookup.
 * @param searchTool - the search tool name, for an unknown-id message.
 * @returns the package's result object.
 */
export async function runCatalogAlgorithm(
  bridge: PythonBridgeConfig,
  id: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  schemasOf: (entry: CatalogEntry) => CatalogSchemas | undefined,
  searchTool: string,
): Promise<unknown> {
  const catalog = await readPythonCatalog(bridge, signal)
  const entry = catalog.entries.find(candidate => candidate.id === id)
  if (entry === undefined) {
    return {
      ok: false,
      algorithm: id,
      refused: `Unknown algorithm id ${JSON.stringify(id)}. Call ${searchTool} to list ids.`,
    }
  }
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
  const schemas = schemasOf(entry)
  if (schemas?.arguments !== undefined) {
    const violations = validateJsonSchemaValue(schemas.arguments, args, 'arguments')
    if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
  }
  return runPythonAlgorithm(bridge, id, args, signal, schemas?.result)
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
