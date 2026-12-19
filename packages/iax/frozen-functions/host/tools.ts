/**
 * The three model-facing tools beside the browser dock: publish a frozen
 * workflow as a Harness function, list the visible functions, and run one.
 * `iax_function_run` is what a model calls when it can infer parameters from
 * the conversation; the same function runs from the browser dock without a
 * model when none is configured.
 */
import { realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  invokeFunction,
  listFunctions,
  publishFunction,
  type FrozenFunctionConfig,
} from './store.js'
import type { RuntimeStatus } from './routes.js'

export const FUNCTION_PUBLISH = 'iax_function_publish'
export const FUNCTION_LIST = 'iax_function_list'
export const FUNCTION_RUN = 'iax_function_run'

export type WorkspaceProbe = (exec: Pick<ToolRunContext, 'signal' | 'agent'>) => Promise<string | undefined>
export type RuntimeSupplier = (sessionId?: string) => Promise<RuntimeStatus>

interface TextBlock {
  type: 'text'
  text: string
}

const objectSchema = { type: 'object', additionalProperties: true } as const
const WORKSPACE_DESCRIPTION =
  'The workspace holding `.iax/workflows` and `.iax/functions`. Omit it and the session\'s own ' +
  'working directory is used, which is almost always what you want.'

function requireString(args: unknown, name: string): string {
  const value = (args as Record<string, unknown> | null)?.[name]
  if (typeof value !== 'string' || value.length === 0) {
    throw new HarnessError(`"${name}" is required and must be a non-empty string`, 'IAX_FUNCTION_INVALID_ARGUMENT')
  }
  return value
}

function optionalString(args: unknown, name: string): string | undefined {
  const value = (args as Record<string, unknown> | null)?.[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new HarnessError(`"${name}" must be a string`, 'IAX_FUNCTION_INVALID_ARGUMENT')
  return value
}

function optionalBoolean(args: unknown, name: string): boolean | undefined {
  const value = (args as Record<string, unknown> | null)?.[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new HarnessError(`"${name}" must be a boolean`, 'IAX_FUNCTION_INVALID_ARGUMENT')
  return value
}

async function workspaceOf(
  args: unknown,
  config: FrozenFunctionConfig,
  probe: WorkspaceProbe | undefined,
  exec: Pick<ToolRunContext, 'signal' | 'agent'>,
): Promise<string | undefined> {
  const named = optionalString(args, 'workspace')
  if (named !== undefined && named.trim() === '') throw new Error('"workspace" must name a directory')
  const session = await probe?.(exec)
  const anchor = session ?? config.workspace
  if (named === undefined) return anchor
  if (anchor === undefined) return named
  const root = realpathSync(anchor)
  const target = realpathSync(named)
  const inside = relative(root, target)
  if (inside === '..' || inside.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(inside)) {
    throw new Error('The named workspace is outside this session or deployment workspace')
  }
  return target
}

function renderPublish(_args: unknown, value: unknown): TextBlock[] {
  const record = (value ?? {}) as Record<string, unknown>
  if (record.needs_selection === true) {
    const options = Array.isArray(record.options) ? record.options.join(', ') : 'private, public'
    return [{ type: 'text', text: `selection needed: ${String(record.refused ?? '')}\noptions: ${options}` }]
  }
  if (record.ok !== true) {
    const lines = [`refused: ${String(record.refused ?? '')}`]
    for (const reason of Array.isArray(record.reasons) ? record.reasons : []) lines.push(`reason: ${String(reason)}`)
    for (const finding of Array.isArray(record.findings) ? record.findings : []) {
      const item = finding as Record<string, unknown>
      lines.push(`${String(item.severity ?? 'error')} ${String(item.where ?? '')}: ${String(item.message ?? '')}`)
    }
    if (typeof record.suggestion === 'string') lines.push(`suggestion: ${record.suggestion}`)
    return [{ type: 'text', text: lines.join('\n') }]
  }
  const offline = (record.offline ?? {}) as Record<string, unknown>
  const lines = record.preview === true
    ? [record.publicEligible === true ? 'Eligible for public or private publication.' : 'Eligible for private publication only.']
    : [
      `published ${String(record.id ?? '')} (${String(record.scope ?? '')}) at ${String(record.directory ?? '')}`,
      `icon: ${String(record.icon ?? 'icon.svg')}`,
    ]
  for (const reason of Array.isArray(record.reasons) ? record.reasons : []) lines.push(`reason: ${String(reason)}`)
  if (record.replaced === true) lines.push('replaced the previous copy')
  if (offline.aiFree === true && offline.offlineCapable !== false) {
    lines.push('offline: no model dependency detected')
  } else {
    for (const defect of Array.isArray(offline.defectsWithoutLlm) ? offline.defectsWithoutLlm : []) {
      lines.push(`defect without a model: ${String(defect)}`)
    }
  }
  const manual = Array.isArray(offline.manualInputs) ? offline.manualInputs : []
  if (manual.length > 0) lines.push(`inputs still filled per run: ${manual.map(String).join(', ')}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderList(_args: unknown, value: unknown): TextBlock[] {
  const record = (value ?? {}) as Record<string, unknown>
  const runtime = (record.runtime ?? {}) as Record<string, unknown>
  const unavailable = Array.isArray(runtime.unavailableCapabilities)
    ? runtime.unavailableCapabilities.map(String)
    : []
  const lines = [
    runtime.aiAvailable === true
      ? 'runtime: a model is available; parameters can be inferred from context'
      : 'runtime: no configured session model; provide remaining required arguments manually' +
        `${unavailable.length > 0 ? `, and unavailable capabilities include ${unavailable.join(', ')}` : ''}`,
  ]
  const functions = Array.isArray(record.functions) ? record.functions as Record<string, unknown>[] : []
  if (functions.length === 0) lines.push('functions: none published')
  for (const item of functions) {
    lines.push(`- ${String(item.id ?? '')}: ${String(item.title ?? '')} — ${String(item.answers ?? '')}`)
    const frozen = item.frozenParameters
    if (frozen !== null && typeof frozen === 'object' && Object.keys(frozen).length > 0) {
      lines.push(`  frozen parameters: ${JSON.stringify(frozen)}`)
    }
    const inputs = (item.inputs ?? {}) as Record<string, unknown>
    for (const kind of ['required', 'optional'] as const) {
      const list = Array.isArray(inputs[kind]) ? inputs[kind] as Record<string, unknown>[] : []
      for (const declaration of list) {
        const choices = Array.isArray(declaration.choices) && declaration.choices.length > 0
          ? ` choices=[${declaration.choices.join(', ')}]` : ''
        const reason = typeof declaration.why_not_inferred === 'string'
          ? ` why_not_inferred="${declaration.why_not_inferred}"` : ''
        const note = typeof declaration.note === 'string' ? ` note="${declaration.note}"` : ''
        lines.push(
          `  ${kind} ${String(declaration.name ?? '')} (${String(declaration.kind ?? 'text')}): ` +
            `${String(declaration.means ?? '')}${choices}${reason}${note}`,
        )
      }
    }
    const offline = (item.offline ?? {}) as Record<string, unknown>
    if (offline.aiFree === true && offline.offlineCapable !== false) lines.push('  offline: no model dependency detected')
    for (const defect of Array.isArray(offline.defectsWithoutLlm) ? offline.defectsWithoutLlm : []) {
      lines.push(`  defect without a model: ${String(defect)}`)
    }
    if (Array.isArray(offline.manualInputs) && offline.manualInputs.length > 0) {
      lines.push(`  inputs still filled per run: ${offline.manualInputs.map(String).join(', ')}`)
    }
  }
  for (const warning of Array.isArray(record.warnings) ? record.warnings : []) {
    lines.push(`warning: ${String(warning)}`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderRun(_args: unknown, value: unknown): TextBlock[] {
  const record = (value ?? {}) as Record<string, unknown>
  if (record.needs_input === true) {
    const questions = Array.isArray(record.questions) ? record.questions as Record<string, unknown>[] : []
    const lines = [`needs_input: ${String(record.refused ?? '')}`]
    for (const question of questions) {
      const suggested = question.suggested === undefined || question.suggested === null
        ? ''
        : ` [suggested: ${String(question.suggested)}]`
      lines.push(
        `- ${String(question.parameter ?? '')} (${String(question.kind ?? '')}): ${String(question.means ?? '')}` +
          `${question.reason === undefined ? '' : ` — ${String(question.reason)}`}` +
          `${Array.isArray(question.choices) && question.choices.length > 0 ? ` [choices: ${question.choices.join(', ')}]` : ''}` +
          suggested,
      )
    }
    return [{ type: 'text', text: lines.join('\n') }]
  }
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/**
 * Publish a frozen workflow into the Harness function stores.
 * @param config - deployment storage and runtime configuration.
 * @param probe - session workspace lookup.
 * @param home - the Harness home used for the public store.
 * @returns the tool definition.
 */
export function functionPublishTool(
  config: FrozenFunctionConfig,
  probe: WorkspaceProbe | undefined,
  home: () => string | undefined,
): ToolDefinition {
  return {
    name: FUNCTION_PUBLISH,
    description:
      'Publish one active frozen workflow (`.iax/workflows/<name>`) as a frozen function of ' +
      'this Harness, beside the Desktop app publisher (`iam_app_publish`). A frozen function ' +
      'can start before a conversation. Use preview: true to inspect scope eligibility, frozen inputs, ' +
      'and model or network dependencies without publishing. Ask the user to choose an eligible scope. ' +
      'Replace model-dependent steps with deterministic steps or explicit inputs when feasible, then ' +
      'freeze the revised workflow and preview again. Explain remaining limitations before publishing. ' +
      'Publishing: (1) generates a deterministic icon from the title ' +
      'and name; (2) copies the workflow and metadata into the chosen store -- `private` under ' +
      '`<workspace>/.iax/functions/` (only this workspace), `public` under the Harness home (all ' +
      'workspaces); a public publish is REFUSED with reasons when the workflow depends on its ' +
      'workspace (absolute paths, `.iax` paths, cwd reads, workspace env bindings, or a manifest ' +
      'workspace declaration), in which case publish it as private; (3) freezes parameters and ' +
      'reports what breaks without a model. `frozen_parameters` fixes values (manifest `default` ' +
      'and single-choice enums are frozen automatically); results with `offline.defectsWithoutLlm` ' +
      'name the steps that still need a model or the network, and the publish still succeeds so ' +
      'the user can decide. Only active workflows publish; drafts and TODO placeholders are refused.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The frozen workflow name under .iax/workflows.' },
        scope: {
          type: 'string',
          enum: ['private', 'public'],
          description: 'private = this workspace only; public = every workspace. Omit to ask the user; the tool answers needs_selection.',
        },
        title: { type: 'string', description: 'Optional display title; defaults to manifest.title.' },
        frozen_parameters: {
          type: 'object',
          description: 'Input values fixed at publish time; keys must be declared inputs.',
          additionalProperties: true,
        },
        replace: { type: 'boolean', description: 'Replace an already-published function of the same name and scope.' },
        preview: { type: 'boolean', description: 'Inspect eligibility and dependencies without publishing. Scope may be omitted.' },
        workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
      },
      required: ['name'],
      additionalProperties: false,
    },
    output: { schema: objectSchema, render: renderPublish },
    presentCall: args => ({ card: 'generic', title: `Publish function: ${(args as { name?: string })?.name ?? ''}` }),
    async execute(args, exec) {
      const rawScope = (args as { scope?: unknown } | null)?.scope
      const preview = optionalBoolean(args, 'preview') === true
      if ((rawScope === undefined || rawScope === null) && !preview) {
        return {
          ok: false,
          needs_selection: true,
          refused: 'choose whether this frozen function is private (this workspace only) or public (every workspace)',
          options: ['private', 'public'],
        }
      }
      if (rawScope != null && rawScope !== 'private' && rawScope !== 'public') {
        throw new Error('"scope" must be private or public')
      }
      const workspace = await workspaceOf(args, config, probe, exec)
      if (workspace === undefined) {
        throw new Error('Publishing a frozen function needs a workspace; pass "workspace" or run in a session with one')
      }
      const frozenParameters = (args as { frozen_parameters?: unknown } | null)?.frozen_parameters
      if (frozenParameters !== undefined
          && (typeof frozenParameters !== 'object' || frozenParameters === null || Array.isArray(frozenParameters))) {
        throw new Error('"frozen_parameters" must be an object')
      }
      const title = optionalString(args, 'title')
      const replace = optionalBoolean(args, 'replace')
      return publishFunction({
        workspace,
        name: requireString(args, 'name'),
        scope: rawScope ?? 'private',
        preview,
        signal: exec.signal,
        ...(title === undefined ? {} : { title }),
        ...(frozenParameters === undefined ? {} : { frozenParameters: frozenParameters as Record<string, unknown> }),
        ...(replace === undefined ? {} : { replace }),
        config,
        ...(home() === undefined ? {} : { home: home() }),
      })
    },
  }
}

/**
 * List the frozen functions visible in the current workspace plus runtime facts.
 * @param config - deployment storage and runtime configuration.
 * @param probe - session workspace lookup.
 * @param home - the Harness home used for the public store.
 * @param runtime - current AI availability.
 * @returns the tool definition.
 */
export function functionListTool(
  config: FrozenFunctionConfig,
  probe: WorkspaceProbe | undefined,
  home: () => string | undefined,
  runtime: RuntimeSupplier,
): ToolDefinition {
  return {
    name: FUNCTION_LIST,
    description:
      'List every frozen function of this Harness visible from the session workspace: the ' +
      'workspace\'s private functions plus all public ones, each with its id (`private:<name>` ' +
      'or `public:<name>`), title, input declarations, frozen parameters and offline defects. ' +
      'Also reports whether a usable model is available: without one, frozen ' +
      'functions still run offline but every required input must be supplied by the user and ' +
      'model-backed capabilities such as skills are unavailable.',
    parameters: {
      type: 'object',
      properties: { workspace: { type: 'string', description: WORKSPACE_DESCRIPTION } },
      additionalProperties: false,
    },
    output: { schema: objectSchema, render: renderList },
    presentCall: () => ({ card: 'generic', title: 'List frozen functions' }),
    async execute(args, exec) {
      const workspace = await workspaceOf(args, config, probe, exec)
      const listed = listFunctions({
        ...(workspace === undefined ? {} : { workspace }),
        config,
        ...(home() === undefined ? {} : { home: home() }),
      })
      return {
        workspace: workspace ?? null,
        runtime: await runtime(exec.agent?.id),
        functions: listed.functions.map((item) => {
          const { iconSvg: _iconSvg, ...rest } = item
          return rest
        }),
        warnings: listed.warnings,
      }
    },
  }
}

/**
 * Run one frozen function, taking any missing arguments from the caller.
 * @param config - deployment storage and runtime configuration.
 * @param probe - session workspace lookup.
 * @param home - the Harness home used for the public store.
 * @returns the tool definition.
 */
export function functionRunTool(
  config: FrozenFunctionConfig,
  probe: WorkspaceProbe | undefined,
  home: () => string | undefined,
): ToolDefinition {
  return {
    name: FUNCTION_RUN,
    description:
      'Run one frozen function published to this Harness and return its report. WHEN A MODEL ' +
      'IS AVAILABLE, infer the function\'s inputs from the conversation context, workspace facts ' +
      'and the function\'s input declarations from iax_function_list, then call this tool with ' +
      'the inferred `arguments`. A required input the manifest marks with why_not_inferred (or ' +
      'anything you cannot infer honestly) must NOT be guessed: either omit it and let the result ' +
      'return `needs_input: true` with `questions[]`, then ask the user with ask_user_question in ' +
      'the manifest\'s order and call again with the answers, or ask first. A refusal comes back ' +
      'as a normal `{ok:false, refused}` value naming what was wrong; do not retry with guessed ' +
      'values. Execution starts the published workflow locally. Check the listed dependency report ' +
      'for any steps that still require a model or network. Pass `function` as `private:<name>`/`public:<name>` or a bare ' +
      'name plus optional `scope`.',
    parameters: {
      type: 'object',
      properties: {
        function: { type: 'string', description: 'Function id `private:<name>`/`public:<name>`, or its name.' },
        arguments: {
          type: 'object',
          description: 'Run keywords keyed by the declared input names; frozen parameters are merged automatically.',
          additionalProperties: true,
        },
        scope: {
          type: 'string',
          enum: ['private', 'public'],
          description: 'Which store a bare function name addresses; omitted checks private first, then public.',
        },
        workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
      },
      required: ['function'],
      additionalProperties: false,
    },
    output: { schema: objectSchema, render: renderRun },
    presentCall: args => ({ card: 'generic', title: `Run function: ${(args as { function?: string })?.function ?? ''}` }),
    async execute(args, exec) {
      const reference = requireString(args, 'function')
      const scope = optionalString(args, 'scope')
      if (scope !== undefined && scope !== 'private' && scope !== 'public') {
        throw new Error('"scope" must be private or public')
      }
      const supplied = (args as { arguments?: unknown } | null)?.arguments
      if (supplied !== undefined
          && (typeof supplied !== 'object' || supplied === null || Array.isArray(supplied))) {
        throw new Error('"arguments" must be an object of run() keywords')
      }
      const workspace = await workspaceOf(args, config, probe, exec)
      const named = /^(private|public):(.+)$/.exec(reference)
      return invokeFunction({
        ...(workspace === undefined ? {} : { workspace }),
        ...(named === null
          ? { name: reference, ...(scope === undefined ? {} : { scope: scope as 'private' | 'public' }) }
          : { id: reference }),
        ...(supplied === undefined ? {} : { arguments: supplied as Record<string, unknown> }),
        config,
        ...(home() === undefined ? {} : { home: home() }),
        signal: exec.signal,
      })
    },
  }
}
