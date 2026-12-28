/**
 * Generic model-bound data policy for IAX profiles.
 *
 * One gateway owns the provider boundary, ordinary file tools stay away from
 * geometry documents, and callers supply their own admission and redaction
 * rules on top. The strict IAX protection profile and the ordinary IAX profile
 * share this engine so every model request and every guarded tool call passes
 * through the same checks.
 */
import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision, ToolExecution, ToolExecutionResult, ToolGuardDenial } from '@deepseek-ai/dsh-tools'

/** Stable error code for blocked model requests and denied file access. */
export const MODEL_DATA_BLOCKED = 'IAX_MODEL_DATA_BLOCKED'

/** Default geometry document extensions ordinary file tools must not read. */
export const DEFAULT_GEOMETRY_EXTENSIONS = [
  '.iaxp', '.iam', '.iamh', '.iac', '.iach', '.iaa', '.iaah', '.dwg', '.dxf', '.ifc',
] as const

/** File-reading tools and the argument fields that name their target path. */
const FILE_TOOL_PATHS: Readonly<Record<string, readonly string[]>> = {
  read: ['file_path'],
  read_image: ['file_path'],
  grep: ['path'],
  glob: ['path'],
}

const DEFAULT_FILE_MESSAGE = 'Geometry and spatial documents stay local. Use a local analysis tool for a summary instead of reading the file or directory.'

const GENERAL_EXECUTION_TOOLS = new Set([
  'bash', 'pwsh', 'run_code', 'cua_run_code', 'job_output', 'plugin_manager',
  'terminal_open', 'terminal_send', 'terminal_read',
])

/**
 * Deny general execution and unscoped content reads by a standard IAX Agent.
 * @param exec - The normalized tool execution about to dispatch.
 * @param policy - File extensions and directories reserved for local analysis.
 * @param workingDirectory - Current local directory used by the file tools, or the original workspace if unchanged.
 * @returns A denial for an unrestricted execution or an unverified file, otherwise undefined.
 */
export function guardStandardModelTool(
  exec: Readonly<ToolExecution>, policy: GeometryFilePolicy, workingDirectory?: string,
): ToolGuardDenial | undefined {
  if (exec.agent === undefined) return undefined
  const info = { name: 'HarnessError', code: MODEL_DATA_BLOCKED }
  if (GENERAL_EXECUTION_TOOLS.has(exec.name)) {
    return { info, reason: 'General execution is unavailable to the model in IAX. Use task discovery and local analysis for geometry.' }
  }
  if (exec.name === 'apply_patch') return { info, reason: 'Use write or edit on one workspace text file at a time.' }
  if (exec.name !== 'read' && exec.name !== 'read_image' && exec.name !== 'grep' && exec.name !== 'edit') return undefined
  const denial = { info, reason: 'Choose a regular, non-geometry file in the session workspace. Use glob to find filenames and local analysis for geometry.' }
  const args = exec.arguments as { file_path?: unknown; path?: unknown } | null
  const path = exec.name === 'grep' ? args?.path : args?.file_path
  const cwd = exec.agent.session.header.cwd
  if (typeof path !== 'string' || path.length === 0 || cwd === undefined
    || exec.target !== undefined || geometryPathDenied(path, policy)) return denial
  try {
    const workspace = realpathSync(cwd)
    const candidate = resolve(workingDirectory ?? workspace, path)
    const file = realpathSync(candidate)
    const within = relative(workspace, file)
    if (file !== candidate || within === '' || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) return denial
    if (!statSync(file).isFile() || geometryPathDenied(file, policy)) return denial
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error)) throw error
    return denial
  }
  return undefined
}

/** Which paths ordinary file tools must not read. */
export interface GeometryFilePolicy {
  /** Lowercase file extensions, with leading dot, whose content stays local. */
  readonly extensions?: readonly string[]
  /** Directory paths or path fragments whose contents stay local. */
  readonly directories?: readonly string[]
  /** Model-facing reason for a denied file-tool call. */
  readonly message?: string
  /** Error code recorded on a denied file-tool call. */
  readonly code?: string
}

/** One local audit record for a policy decision; it never carries raw paths or content. */
export interface ModelDataAuditEvent {
  readonly time: string
  readonly policy: string
  readonly kind: 'request' | 'tool'
  readonly decision: 'allow' | 'deny'
  readonly tool?: string
  readonly code?: string
  readonly reason?: string
  /** Session or Agent id, when known; file sinks may hash it before writing. */
  readonly sessionId?: string
  /** SHA-256 prefix of the guarded path or subject, when known. */
  readonly subject?: string
}

/** A model-bound data policy enforced at the provider and tool boundaries. */
export interface ModelDataPolicy {
  /** Policy level name recorded in audit entries; defaults to the code. */
  readonly name?: string
  /** Error code attached to blocked provider requests. */
  readonly code: string
  /** Returns the denial message for one provider request, or undefined to allow it. */
  admitRequest?(options: GenerateOptions): string | undefined
  /** Receives the last provider usage record when an admitted request settles. */
  settleUsage?(options: GenerateOptions, usage: TokenUsage): void
  /** Returns a guard denial for one tool call, or undefined to allow it. */
  admitTool?(exec: Readonly<ToolExecution>): ToolGuardDenial | undefined
  /** Rewrites a failed tool result before it reaches the model. */
  redactFailure?(
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>,
    decision: PostToolDecision,
  ): PostToolDecision
  /** Checks one normalized tool outcome before it reaches the model; return a decision to replace or block it. */
  admitResult?(
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>,
    decision: PostToolDecision,
  ): PostToolDecision | undefined
  /** Geometry file access rule for ordinary file tools. */
  readonly files?: GeometryFilePolicy
  /** Receives one metadata-only record per policy decision; failures are contained. */
  readonly audit?: (event: ModelDataAuditEvent) => void
}

/** Fill defaults for a geometry file policy; explicit empty lists disable a rule. */
export function geometryFilePolicy(input: {
  readonly extensions?: readonly string[]
  readonly directories?: readonly string[]
  readonly message?: string
} = {}): GeometryFilePolicy {
  return {
    extensions: input.extensions ?? DEFAULT_GEOMETRY_EXTENSIONS,
    directories: input.directories ?? [],
    ...(input.message === undefined ? {} : { message: input.message }),
  }
}

function pathSegments(path: string): string[] {
  const segments: string[] = []
  for (const part of path.replaceAll('\\', '/').toLowerCase().split('/')) {
    if (part.length === 0 || part === '.') continue
    if (part === '..') {
      segments.pop()
      continue
    }
    segments.push(part)
  }
  return segments
}

function containsSegments(segments: readonly string[], directory: readonly string[]): boolean {
  if (directory.length === 0 || directory.length > segments.length) return false
  for (let start = 0; start + directory.length <= segments.length; start++) {
    if (directory.every((segment, offset) => segments[start + offset] === segment)) return true
  }
  return false
}

function geometryExtensions(policy: GeometryFilePolicy): ReadonlySet<string> {
  return new Set((policy.extensions ?? DEFAULT_GEOMETRY_EXTENSIONS).map(extension =>
    extension.startsWith('.') ? extension.toLowerCase() : `.${extension.toLowerCase()}`,
  ))
}

/** Whether one path argument names a geometry document or lies in a protected directory. */
export function geometryPathDenied(
  path: string,
  policy: GeometryFilePolicy = {},
  extensions: ReadonlySet<string> = geometryExtensions(policy),
): boolean {
  const segments = pathSegments(path)
  const name = segments[segments.length - 1] ?? ''
  const dot = name.lastIndexOf('.')
  if (dot >= 0 && extensions.has(name.slice(dot))) return true
  return (policy.directories ?? []).map(directory => pathSegments(directory))
    .some(directory => containsSegments(segments, directory))
}

/** `*.ext` and `*.{a,b}` include globs that name a geometry extension directly. */
function includeNamesGeometry(include: string, extensions: ReadonlySet<string>): boolean {
  const pattern = include.trim().toLowerCase()
  const match = /^\*\.\{([^}]+)\}$/u.exec(pattern) ?? /^\*\.([a-z0-9]+)$/u.exec(pattern)
  const listed = match?.[1]
  if (listed === undefined) return false
  return listed.split(',').map(extension => `.${extension}`).some(extension => extensions.has(extension))
}

interface FileAccessCheck {
  readonly denial?: ToolGuardDenial
  /** The path argument inspected for the audit hash, when one was supplied. */
  readonly subject?: string
}

function fileAccessGuard(policy: GeometryFilePolicy): (exec: Readonly<ToolExecution>) => FileAccessCheck {
  const extensions = geometryExtensions(policy)
  const message = policy.message ?? DEFAULT_FILE_MESSAGE
  const code = policy.code ?? MODEL_DATA_BLOCKED
  const deny = (subject: string): FileAccessCheck => ({
    denial: { reason: message, info: { name: 'HarnessError', code } },
    subject,
  })
  return (exec) => {
    const fields = FILE_TOOL_PATHS[exec.name]
    if (fields === undefined) return {}
    const args = exec.arguments
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return {}
    const record = args as Record<string, unknown>
    let subject: string | undefined
    for (const field of fields) {
      const value = record[field]
      if (typeof value !== 'string' || value.length === 0) continue
      subject ??= value
      if (geometryPathDenied(value, policy, extensions)) return deny(value)
    }
    if (exec.name === 'grep' && typeof record.include === 'string' && includeNamesGeometry(record.include, extensions)) {
      return deny(record.include)
    }
    return subject === undefined ? {} : { subject }
  }
}

function auditHash(value: string | undefined): string | undefined {
  return value === undefined ? undefined : createHash('sha256').update(value).digest('hex').slice(0, 16)
}

async function* refused(code: string, message: string): AsyncIterable<StreamChunk> {
  yield { type: 'finish', reason: { kind: 'error', failure: { code, message } } }
}

async function* reportUsage(stream: AsyncIterable<StreamChunk>, options: GenerateOptions, settle: NonNullable<ModelDataPolicy['settleUsage']>): AsyncIterable<StreamChunk> {
  let usage: TokenUsage | undefined
  try {
    for await (const chunk of stream) {
      if (chunk.type === 'usage') usage = chunk.usage
      yield chunk
    }
  } finally {
    if (usage !== undefined) settle(options, usage)
  }
}

/**
 * Install one data policy on a profile: every provider request passes the
 * gateway, guarded tools are checked before dispatch, and failed tool outcomes
 * may be rewritten before the model sees them.
 * @param ctx - profile plugin context owning the hooks and guard.
 * @param policy - admission rule, tool checks, and geometry file restrictions.
 */
export function applyModelDataPolicy(
  ctx: Pick<Context, 'on' | 'effect' | 'tools'>,
  policy: ModelDataPolicy,
): void {
  const fileGuard = policy.files === undefined ? undefined : fileAccessGuard(policy.files)
  const label = policy.name ?? policy.code
  const audit = (event: Omit<ModelDataAuditEvent, 'time' | 'policy'>): void => {
    if (policy.audit === undefined) return
    try {
      policy.audit({ time: new Date().toISOString(), policy: label, ...event })
    } catch {
      // An audit sink failure must never change a policy decision.
    }
  }
  if (policy.admitTool !== undefined || fileGuard !== undefined) {
    ctx.effect(() => ctx.tools.guard((exec) => {
      const admitted = policy.admitTool?.(exec)
      const checked = fileGuard?.(exec)
      const denial = admitted ?? checked?.denial
      audit({
        kind: 'tool',
        decision: denial === undefined ? 'allow' : 'deny',
        tool: exec.name,
        ...(denial?.info?.code === undefined ? {} : { code: denial.info.code }),
        ...(denial?.reason === undefined ? {} : { reason: denial.reason }),
        ...(exec.agent === undefined ? {} : { sessionId: exec.agent.id }),
        ...(checked?.subject === undefined ? {} : { subject: auditHash(checked.subject) }),
      })
      return denial
    }))
  }
  if (policy.admitResult !== undefined) {
    const admitResult = policy.admitResult
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      return admitResult(exec, result, decision) ?? decision
    }, { prepend: true })
  }
  if (policy.redactFailure !== undefined) {
    const redact = policy.redactFailure
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      return redact(exec, result, decision)
    }, { prepend: true })
  }
  ctx.on('llm/stream', (options, next) => {
    const denial = policy.admitRequest?.(options)
    audit({
      kind: 'request',
      decision: denial === undefined ? 'allow' : 'deny',
      ...(denial === undefined ? {} : { code: policy.code, reason: denial }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    })
    if (denial !== undefined) return refused(policy.code, denial)
    const stream = next()
    return policy.settleUsage === undefined ? stream : reportUsage(stream, options, policy.settleUsage)
  })
}
