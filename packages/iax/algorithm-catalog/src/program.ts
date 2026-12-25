/** Run generated Python through a configured local isolation runner. @module */

import { existsSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { scrubbedParentEnv, type SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { ToolArgsError, validateJsonSchemaValue, type JsonSchemaNode, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { projectDomain, resolveSessionProject } from './python.js'

/** Configuration of the trusted launcher that owns the local Python sandbox. */
export interface IsolatedProgramRunner {
  /** An absolute executable path followed by deployment-owned argv. */
  readonly command: readonly [string, ...string[]]
  /** Time from runner launch to program completion, in milliseconds. */
  readonly timeoutMs: number
  /** Time allowed for the runner to terminate its sandbox, in milliseconds. */
  readonly terminationMs: number
}

const protocol = 'iax.program-run/1'
const maxCodeBytes = 48 * 1024
const maxProtocolBytes = 16 * 1024
const metricName = /^[a-z][a-z0-9_.]{0,79}$/u
const parameters: JsonSchemaNode = {
  type: 'object',
  properties: {
    project_path: { type: 'string', description: 'An existing IAM, IAC, or IAA project in the session workspace. The program reads it through project_path.' },
    code: { type: 'string', description: 'Python source. Use the domain package bound as algorithms, and assign a dictionary of scalar measurements to metrics. Scratch files can be written under scratch_dir.' },
    metrics: { type: 'array', items: { type: 'string' }, description: 'Names of the numeric or boolean measurements to return. Include units in quantity names, such as area_m2. List only values needed to answer the task.' },
  },
  required: ['project_path', 'code', 'metrics'], additionalProperties: false,
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function parseMetrics(stdout: string, names: readonly string[]): Record<string, number | boolean> {
  let value: unknown
  try {
    value = JSON.parse(stdout)
  } catch (cause) {
    throw new HarnessError('The local program did not return a measurement object.', 'IAX_PROGRAM_RESULT_INVALID', { cause })
  }
  const response = record(value)
  const metrics = record(response?.metrics)
  if (response?.schema !== protocol || Object.keys(response).length !== 2
    || metrics === undefined || Object.keys(metrics).length !== names.length) {
    throw new HarnessError('The local program must return exactly the requested scalar measurements.', 'IAX_PROGRAM_RESULT_INVALID')
  }
  const output: Record<string, number | boolean> = {}
  for (const name of names) {
    const item = Object.hasOwn(metrics, name) ? metrics[name] : undefined
    if (typeof item !== 'boolean' && (typeof item !== 'number' || !Number.isFinite(item))) {
      throw new HarnessError('The local program must return exactly the requested scalar measurements.', 'IAX_PROGRAM_RESULT_INVALID')
    }
    output[name] = item
  }
  return output
}

function runnerEnvironment(): NodeJS.ProcessEnv {
  const allowed = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'])
  return Object.fromEntries(Object.keys(scrubbedParentEnv()).filter(key => !allowed.has(key.toUpperCase())).map(key => [key, undefined]))
}

function workerEnvironment(workspace: string | undefined): NodeJS.ProcessEnv {
  const env = runnerEnvironment()
  const keep = [
    'PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE',
    'LANG', 'LC_ALL', 'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'IAM_ALGORITHMS_LIBRARY',
    'IAM_C_LIBRARY', 'IAX_DRAFT_C_LIBRARY', 'IAM_DRAFT_C_LIBRARY', 'IAX_PLATFORM_ROOT',
    'IAM_BRIDGE_PYTHON', 'IAX_PYTHON', 'PYTHON', 'IAM_SANDBOX_RUNNER', 'ELECTRON_RUN_AS_NODE',
    'IAM_PYTHON_PACKAGE_DIR', 'IAC_PYTHON_PACKAGE_DIR', 'IAA_PYTHON_PACKAGE_DIR', 'IAX_PYTHON_PACKAGE_DIR',
  ]
  for (const key of keep) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  const pythonPaths: string[] = []
  const addPath = (value: string | undefined): void => {
    if (value === undefined || value.length === 0) return
    if (!pythonPaths.includes(value)) pythonPaths.push(value)
  }
  addPath(process.env.PYTHONPATH)
  for (const key of ['IAM_PYTHON_PACKAGE_DIR', 'IAC_PYTHON_PACKAGE_DIR', 'IAA_PYTHON_PACKAGE_DIR', 'IAX_PYTHON_PACKAGE_DIR']) {
    addPath(process.env[key])
  }
  const here = dirname(fileURLToPath(import.meta.url))
  const sibling = join(here, '..', '..', '..', '..', '..', 'IAX')
  const platformRoot = process.env.IAX_PLATFORM_ROOT ?? (existsSync(sibling) ? sibling : undefined)
  if (platformRoot !== undefined) {
    const platform = process.platform === 'win32' ? 'win-native'
      : process.platform === 'linux' ? 'linux-native'
        : process.platform === 'darwin' ? 'macos-native' : undefined
    if (platform !== undefined) {
      for (const domain of ['IAM', 'IAC', 'IAA']) {
        const candidate = join(platformRoot, 'build', 'CMakePlatforms', platform, 'IAX', domain, 'Host', 'Python')
        if (existsSync(candidate)) addPath(candidate)
      }
    }
  }
  env.PYTHONPATH = pythonPaths.join(delimiter)
  env.PYTHONIOENCODING = 'utf-8'
  env.PYTHONNOUSERSITE = '1'
  if (workspace !== undefined) env.IAX_EXECUTION_WORKSPACE = workspace
  return env
}

function localWorkerCommand(): { launcher: string; args: string[]; env: NodeJS.ProcessEnv } | undefined {
  const encoded = process.env.IAX_PROGRAM_RUNNER_JSON
  let prefix: string[] = []
  if (encoded !== undefined && encoded.length > 0) {
    try {
      const parsed: unknown = JSON.parse(encoded)
      if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(item => typeof item === 'string' && item.length > 0)) {
        throw new HarnessError('IAX_PROGRAM_RUNNER_JSON must be a non-empty string array.', 'IAX_PROGRAM_RUNNER_INVALID')
      }
      prefix = parsed
    } catch (cause) {
      if (cause instanceof HarnessError) throw cause
      throw new HarnessError('IAX_PROGRAM_RUNNER_JSON must be a non-empty string array.', 'IAX_PROGRAM_RUNNER_INVALID', { cause })
    }
  } else if (process.env.IAX_ALLOW_UNSAFE_PROGRAMS !== '1') {
    return undefined
  }
  const python = process.env.IAM_BRIDGE_PYTHON ?? process.env.IAX_PYTHON ?? process.env.PYTHON
    ?? (process.platform === 'win32' ? 'python' : 'python3')
  const worker = fileURLToPath(new URL('../python/program.py', import.meta.url))
  const command = [python, '-B', worker]
  return {
    launcher: prefix[0] ?? python,
    args: [...prefix.slice(1), ...command],
    env: workerEnvironment(undefined),
  }
}

async function stopRunner(handle: SubprocessHandle, terminationMs: number): Promise<void> {
  const message = 'The isolation runner did not confirm termination. Check its local state before retrying.'
  let exited: boolean
  try {
    handle.terminate()
    exited = await handle.waitForExit(AbortSignal.timeout(terminationMs))
  } catch (cause) {
    throw new HarnessError(message, 'IAX_PROGRAM_TERMINATION_UNCONFIRMED', { cause })
  }
  if (!exited) throw new HarnessError(message, 'IAX_PROGRAM_TERMINATION_UNCONFIRMED')
}

/**
 * Run one isolated Python program that returns bounded scalar measurements.
 * @param ctx - Plugin scope that supplies the subprocess service.
 * @param runner - Resolved deployment settings, or undefined to disable program execution.
 * @param input - Program source, metrics and project path.
 * @param exec - Tool execution context carrying cancellation and the session workspace.
 * @param options - Optional task-grant restrictions passed to the program worker.
 * @returns The bounded corpus or a refusal when the runner is unavailable.
 */
export async function runIsolatedProgram(
  ctx: Context,
  runner: IsolatedProgramRunner | undefined,
  input: unknown,
  exec: Parameters<ToolDefinition['execute']>[1],
  options: { allowedAlgorithms?: readonly string[]; allowedDirectFunctions?: readonly string[] } = {},
): Promise<Record<string, unknown>> {
  exec.signal.throwIfAborted()
  const violations = validateJsonSchemaValue(parameters, input, 'arguments')
  if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
  const { code, project_path: path, metrics: names } = input as { code: string; project_path: string; metrics: string[] }
  if (code.trim().length === 0 || Buffer.byteLength(code) > maxCodeBytes) {
    throw new ToolArgsError(['Supply Python source up to 48 KiB.'])
  }
  if (names.length === 0 || names.length > 32 || names.some(name => !metricName.test(name)) || new Set(names).size !== names.length) {
    throw new ToolArgsError(['Request 1 to 32 unique scalar metric names using lowercase letters, digits, dots or underscores.'])
  }
  const subprocess = ctx.get('subprocess')
  if (subprocess === undefined) {
    return { ok: false, refused: 'The isolated local Python runner is unavailable. Use a described local algorithm or ask the profile administrator to configure the runner.' }
  }
  const workspace = exec.agent?.session.header.cwd
  const project = await resolveSessionProject(workspace, path)
  const domain = projectDomain(project)
  if (domain === undefined) throw new ToolArgsError(['Choose an IAM, IAC, or IAA project file.'])
  let launcher: string
  let args: string[]
  let env: NodeJS.ProcessEnv
  let cwd: string
  let timeoutMs: number
  let terminationMs: number
  if (runner !== undefined) {
    ;[launcher, ...args] = runner.command
    env = runnerEnvironment()
    cwd = dirname(launcher)
    timeoutMs = runner.timeoutMs
    terminationMs = runner.terminationMs
  } else {
    const local = localWorkerCommand()
    if (local === undefined) {
      return { ok: false, refused: 'The isolated local Python runner is unavailable. Use a described local algorithm or ask the profile administrator to configure the runner.' }
    }
    launcher = local.launcher
    args = local.args
    env = local.env
    if (workspace !== undefined) env.IAX_EXECUTION_WORKSPACE = workspace
    cwd = workspace ?? dirname(fileURLToPath(new URL('../python/program.py', import.meta.url)))
    timeoutMs = 60_000
    terminationMs = 3_000
  }
  const deadline = AbortSignal.timeout(timeoutMs)
  const signal = AbortSignal.any([exec.signal, deadline])
  let stdout: string
  try {
    const executable = await subprocess.resolveExecutable(launcher, undefined, signal)
    const handle = subprocess.spawn({
      argv: [executable, ...args], cwd: runner === undefined ? cwd : dirname(executable), env, signal, graceMs: terminationMs,
      stdio: {
        stdin: {
          data: JSON.stringify({
            schema: protocol, domain, project_path: project, code, metrics: names,
            ...(options.allowedAlgorithms === undefined ? {} : { allowed_algorithms: options.allowedAlgorithms }),
            ...(options.allowedDirectFunctions === undefined ? {} : { allowed_direct_functions: options.allowedDirectFunctions }),
          }),
        },
        stdout: { maxBytes: maxProtocolBytes }, stderr: { maxBytes: 1024 },
      },
    })
    let outcome
    try {
      outcome = await handle.done
    } finally {
      await stopRunner(handle, terminationMs)
    }
    signal.throwIfAborted()
    if (outcome.exitCode !== 0 || outcome.signal !== null) {
      throw new HarnessError('The isolated program failed. Check the Python code and domain runtime.', 'IAX_PROGRAM_EXECUTION_FAILED')
    }
    const result = handle.collected.stdout?.readFrom(0)
    if (result === undefined || result.lossy) {
      throw new HarnessError('The local program output exceeded the measurement protocol limit.', 'IAX_PROGRAM_RESULT_INVALID')
    }
    stdout = result.text
  } catch (cause) {
    if (cause instanceof HarnessError && cause.code === 'IAX_PROGRAM_TERMINATION_UNCONFIRMED') {
      ctx.logger.warn(cause.message)
      throw cause
    }
    exec.signal.throwIfAborted()
    if (deadline.aborted) throw new HarnessError('The isolated program reached its time limit.', 'IAX_PROGRAM_TIMEOUT', { cause })
    if (cause instanceof HarnessError && cause.code.startsWith('IAX_PROGRAM_')) throw cause
    throw new HarnessError('The isolated Python launcher could not run. Check the local runner configuration.', 'IAX_PROGRAM_EXECUTION_FAILED', { cause })
  }
  return {
    ok: true,
    corpus: {
      schema: 'iax.model-corpus/1', source: { kind: 'program', id: 'iax_program_run' },
      summary: 'Local analysis program completed.', metrics: parseMetrics(stdout, names),
    },
  }
}

/**
 * Define the local program tool. With no isolated launcher it refuses before spawning.
 * @param ctx - Plugin scope that supplies the subprocess service.
 * @param runner - Resolved deployment settings, or undefined to disable program execution.
 * @returns A tool returning bounded scalar measurements with no child diagnostics.
 */
export function programRunTool(ctx: Context, runner: IsolatedProgramRunner | undefined): ToolDefinition {
  return {
    name: 'iax_program_run',
    description: 'Compose local IAM, IAC, or IAA algorithms in Python when a single described algorithm cannot answer the task. Read the relevant algorithm documentation first. Only the named project and scalar measurements are used. An isolated local runner must be configured.',
    parameters: { ...parameters },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    presentCall: () => ({ card: 'generic', title: 'Run local analysis program' }),
    execute: (input, exec) => runIsolatedProgram(ctx, runner, input, exec),
  }
}
