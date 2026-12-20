import { realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import {
  baseExecutableName,
  discoverPublishSelection,
  PublishRefusalError,
  publish,
  resolvePublishSources,
  resolvePublicFunctionsRoot,
  resolveWorkspaceOutput,
  type AppBase,
  type FunctionSelection,
  type PublishConfig,
} from './publish.js'

/** The one tool this package registers. */
export const APP_PUBLISH = 'iam_app_publish'

export interface AppPublisherConfig extends PublishConfig {
  /** Where the user's workspace is, when the deployment knows. */
  workspace?: string
}

export interface ToolExec {
  signal: AbortSignal
  agent?: unknown
}

export type WorkspaceProbe = (exec: ToolExec) => Promise<string | undefined>

interface TextBlock {
  type: 'text'
  text: string
}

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
  presentCall?: (args: unknown) => ResultIntent | undefined
  presentResult?: (args: unknown, result: { value?: unknown; content?: unknown[] }) => ResultIntent | undefined
  execute: (args: unknown, exec: ToolExec) => Promise<unknown>
}

const objectSchema = { type: 'object', additionalProperties: true } as const
const WORKSPACE_DESCRIPTION =
  'The workspace holding `.iax/functions` and receiving the publish output. Omit it and the ' +
  'session\'s own working directory is used, which is almost always what you want.'
const BUILTIN_IDS = ['import-document', 'render-document'] as const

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

function optionalBoolean(args: unknown, name: string): boolean | undefined {
  const value = (args as Record<string, unknown> | null)?.[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new Error(`"${name}" must be a boolean`)
  return value
}

function validFunctionName(name: string): boolean {
  return name.length > 0 && name.length <= 128 && name === name.trim()
    && name !== '.' && name !== '..' && !name.startsWith('.')
    && !/[:/\\\0\r\n\t]/.test(name)
}

/**
 * The selected frozen functions, in ribbon order.
 *
 * Each entry is `public:<name>`, `private:<name>` (resolved in this workspace)
 * or `{ scope, name, workspace? }`.  An explicit empty array means the caller
 * chose to ship none.
 */
function functionSelectionsOf(args: unknown): FunctionSelection[] | undefined {
  const value = (args as Record<string, unknown> | null)?.functions
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) {
    throw new Error('"functions" must be an array of frozen-function references; [] ships none')
  }
  // Old conversations passed raw workflow names; direct workflow publishing is
  // gone, so say what to do instead of treating them as function references.
  const legacy = (args as Record<string, unknown> | null)?.workflows
  if (legacy !== undefined && legacy !== null) {
    throw new Error('"workflows" is not published directly; publish frozen functions first and select them with "functions"')
  }
  const selections: FunctionSelection[] = []
  for (const entry of value) {
    if (typeof entry === 'string' && entry.length > 0) {
      const match = /^(private|public):(.+)$/.exec(entry)
      if (match === null || !validFunctionName(match[2] ?? '')) {
        throw new Error(
          `"${entry}" is not a frozen function reference; use public:<name> or private:<name>`,
        )
      }
      selections.push({ scope: match[1] as 'private' | 'public', name: match[2] as string })
      continue
    }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('"functions" entries must be strings or { scope, name, workspace? } objects')
    }
    const record = entry as Record<string, unknown>
    const scope = record.scope
    const name = record.name
    const workspace = record.workspace
    if (scope !== 'private' && scope !== 'public') {
      throw new Error('each function selection needs scope "private" or "public"')
    }
    if (typeof name !== 'string' || !validFunctionName(name)) {
      throw new Error(`"${String(name)}" is not a valid function name`)
    }
    if (workspace !== undefined && (typeof workspace !== 'string' || workspace.length === 0)) {
      throw new Error('a function selection workspace must be a non-empty string')
    }
    selections.push({
      scope,
      name,
      ...(typeof workspace === 'string' ? { workspace } : {}),
    })
  }
  return selections
}

/** The selected built-in app functions, without repeats; [] ships none. */
function builtinNamesOf(args: unknown): string[] | undefined {
  const value = (args as Record<string, unknown> | null)?.builtins
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) {
    throw new Error('"builtins" must be an array of built-in app function ids; [] ships none')
  }
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new Error('"builtins" must contain non-empty ids')
    }
  }
  return [...new Set(value as string[])]
}

/**
 * The answer to "who chooses what ships": candidates for the caller to ask the
 * user about.  The tool never defaults a selection; a call that omitted either
 * field gets this value instead of an app.
 */
function selectionNeeded(
  workspace: string,
  config: AppPublisherConfig,
  home: string | undefined,
  reason: string,
) {
  return {
    ok: false,
    needs_selection: true,
    refused: reason,
    selection: discoverPublishSelection({
      publicRoot: resolvePublicFunctionsRoot(config, home, process.env),
      workspace,
    }),
  }
}

function baseOf(args: unknown): AppBase {
  const value = (args as Record<string, unknown> | null)?.base
  if (value === undefined || value === null) return 'mining'
  if (value !== 'drawing' && value !== 'mining' && value !== 'architecture' && value !== 'civil') {
    throw new Error('"base" must be mining, architecture, civil or drawing')
  }
  return value
}

/**
 * The workspace a call is about: the one it named, else the SESSION's, else the
 * one the deployment configured.
 *
 * The session is asked rather than assumed, for the reason the other tool
 * packages state: a profile is deployment-wide while a session's workspace is
 * the actual one.  A named workspace must stay inside the anchor.
 */
async function workspaceOf(
  args: unknown,
  config: AppPublisherConfig,
  probe: WorkspaceProbe | undefined,
  exec: ToolExec,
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
  if (inside === '..' || inside.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
      || isAbsolute(inside)) {
    throw new Error('The named workspace is outside this session or deployment workspace')
  }
  return target
}

/** The candidate list a selection request renders, so a human sees the choices. */
function selectionLines(record: Record<string, unknown>): string[] {
  const selection = (record.selection ?? {}) as Record<string, unknown>
  const functions = Array.isArray(selection.functions)
    ? selection.functions as Record<string, unknown>[]
    : []
  const builtins = Array.isArray(selection.builtins)
    ? selection.builtins as Record<string, unknown>[]
    : []
  return [
    `selection needed: ${String(record.refused ?? '')}`,
    `functions: ${functions.map(item =>
      `${String(item.id)}${item.publishable === false ? ` (${String(item.reason ?? 'unpublishable')})` : ''}`).join(', ') || 'none'}`,
    `builtins: ${builtins.map(item => String(item.id)).join(', ') || 'none'}`,
  ]
}

function renderPublish(_args: unknown, value: unknown): TextBlock[] {
  const record = (value ?? {}) as Record<string, unknown>
  if (record.needs_selection === true) {
    return [{ type: 'text', text: selectionLines(record).join('\n') }]
  }
  if (record.ok === false) return [{ type: 'text', text: `refused: ${String(record.refused ?? '')}` }]
  const functions = Array.isArray(record.functions) ? record.functions as string[] : []
  const builtins = Array.isArray(record.builtins) ? record.builtins as string[] : []
  const lines = [
    `published: ${String(record.output ?? '')}`,
    `executable: ${String(record.executable ?? '')}`,
    `functions: ${functions.join(', ')}`,
  ]
  if (builtins.length > 0) lines.push(`builtins: ${builtins.join(', ')}`)
  if (typeof record.config === 'string') lines.push(`config: ${record.config}`)
  if (typeof record.zip === 'string') lines.push(`zip: ${record.zip}`)
  if (typeof record.installer === 'string') lines.push(`installer: ${record.installer}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

export function appPublishTool(
  config: AppPublisherConfig,
  probe?: WorkspaceProbe,
  home: () => string | undefined = () => undefined,
): RawToolDefinition {
  return {
    name: APP_PUBLISH,
    description:
      'Publishes a portable desktop app around the platform\'s native program for a domain: ' +
      '`mining` (IamMining, default), `architecture` (IaaArchitecture), `civil` (IacCivil) or ' +
      '`drawing` (IaxDrawing), plus its companion viewers and DLLs, the selected published frozen ' +
      'functions, bridge.py, the vendored bindings, the Python runtime and an iam-app.json ribbon ' +
      'descriptor. The selection comes from the frozen-function stores, not directly from ' +
      'workflows: `public:<name>` reads the public store and `private:<name>` the session ' +
      'workspace\'s `.iax/functions` (or pass `{ scope, name, workspace }` for another workspace). ' +
      'This is a file copy, not a build, and publishing the second app is the same call with ' +
      'another selection. A frozen function whose metadata, manifest or program hash is invalid ' +
      'is refused; a function that declares acceptance_checks must carry passing ' +
      'acceptance_evidence whose recorded result still exists in its workspace and matches its ' +
      'sha256. `functions` and `builtins` together are the selection, and both must be passed on ' +
      'every publish: the order of `functions` becomes ribbon order, and `[]` means that kind ' +
      'ships none. A call that omits either one does not publish; it answers `needs_selection` ' +
      'with the candidates, and that list is what to take to the user (for example with ' +
      'ask_user_question) unless the conversation already determines the choice. `out` is resolved ' +
      'against the workspace and must stay inside it; an existing non-empty target is refused ' +
      'unless force is true. The published app runs its functions through python/bridge.py ' +
      'directly: it needs no Harness installation and no model endpoint. Deployment paths ' +
      'come from IAM_NATIVE_DIR / IAM_FONTS_DIR / IAM_BRIDGE_SCRIPT / IAM_BRIDGE_PYTHON (or ' +
      'the publisher row\'s config), so a packaged Desktop publishes without extra setup; the ' +
      'Python runtime must already carry the packages the workflows import (the platform\'s own ' +
      'iam/ and iam_algorithms/ are copied for you). `builtins` adds deterministic built-in ' +
      'functions that need no model or Harness: "import-document" and "render-document". Each ' +
      'is emitted as a workflow the app\'s ribbon runs, and its native tool is copied beside the ' +
      'executable; a missing tool refuses the publish rather than shipping a button that cannot ' +
      'work. On Windows the publish outputs only a per-user installer (<out>-setup.exe), never ' +
      'an unpacked folder or zip; installing lets the user choose the install folder (default ' +
      '%LOCALAPPDATA%\\Programs), copies the app, adds shortcuts and an uninstall entry, and ' +
      'registers the document types of the bundled viewers with each executable\'s own icon.',
    parameters: {
      type: 'object',
      properties: {
        out: {
          type: 'string',
          description: 'The output path, relative to the workspace and inside it. On Windows ' +
            '<out>-setup.exe is the only output. Replaced only with force. Example: dist/mining-workbench.',
        },
        base: {
          enum: ['mining', 'architecture', 'civil', 'drawing'],
          default: 'mining',
          description: 'Which native program the app is published around.',
        },
        functions: {
          type: 'array',
          items: {
            anyOf: [
              { type: 'string', description: 'public:<name> or private:<name>' },
              {
                type: 'object',
                properties: {
                  scope: { enum: ['private', 'public'] },
                  name: { type: 'string' },
                  workspace: { type: 'string' },
                },
                required: ['scope', 'name'],
                additionalProperties: false,
              },
            ],
          },
          description: 'Published frozen functions to ship, in ribbon order. [] ships none. ' +
            'Omit only to ask the user: the tool then answers with the candidates instead of publishing.',
        },
        builtins: {
          type: 'array',
          items: { enum: [...BUILTIN_IDS] },
          description: 'Built-in deterministic app functions to add to the ribbon; they run bundled ' +
            'native tools and need no model or Harness. [] ships none. Omit only to ask the ' +
            'user: the tool then answers with the candidates instead of publishing.',
        },
        title: { type: 'string', description: 'The window title in iam-app.json.' },
        tab: { type: 'string', description: 'The ribbon tab label; default 能力 / Capabilities.' },
        group: {
          type: 'string',
          description: 'Put every function in one ribbon group with this label instead of ' +
            'grouping by the text before each name\'s last hyphen.',
        },
        force: { type: 'boolean', default: false, description: 'Replace a non-empty output.' },
        workspace: { type: 'string', description: WORKSPACE_DESCRIPTION },
      },
      required: ['out'],
      additionalProperties: false,
    },
    output: { schema: objectSchema, render: renderPublish },
    presentCall: args => ({
      card: 'generic',
      title: `Publish desktop app: ${(args as { out?: string })?.out ?? ''}`,
    }),
    async execute(args, exec) {
      if (exec.signal.aborted) throw new Error('publishing was cancelled')
      const workspace = await workspaceOf(args, config, probe, exec)
      if (workspace === undefined) {
        throw new Error('iam_app_publish needs a workspace; name one or run in a session directory')
      }
      const out = requireString(args, 'out')
      const base = baseOf(args)
      // THE TOOL DOES NOT DEFAULT A SELECTION.  Omission means the caller has
      // not decided yet, and the answer is the list to take to the user -- not
      // an app assembled from a guess.
      const rawFunctions = (args as Record<string, unknown> | null)?.functions
      const rawBuiltins = (args as Record<string, unknown> | null)?.builtins
      if ((args as Record<string, unknown> | null)?.workflows !== undefined
          && (args as Record<string, unknown> | null)?.workflows !== null) {
        return {
          ok: false,
          refused: '"workflows" is not published directly; publish frozen functions first and select them with "functions"',
        }
      }
      if (rawFunctions === undefined || rawFunctions === null
          || rawBuiltins === undefined || rawBuiltins === null) {
        return selectionNeeded(
          workspace,
          config,
          home(),
          'publishing needs an explicit selection. Ask the user which frozen functions and built-in '
          + 'functions to ship (the `selection` field lists the candidates), then call again with both '
          + '`functions` and `builtins`; an empty array means none of that kind. Only skip asking '
          + 'when the conversation already determines the choice.',
        )
      }
      const functionSelections = functionSelectionsOf(args) ?? []
      const builtinNames = builtinNamesOf(args) ?? []
      if (functionSelections.length === 0 && builtinNames.length === 0) {
        return selectionNeeded(
          workspace,
          config,
          home(),
          'nothing was selected. Ask the user for at least one frozen function or built-in function, '
          + 'then call again.',
        )
      }
      const title = optionalString(args, 'title')
      const tab = optionalString(args, 'tab')
      const group = optionalString(args, 'group')
      // Older conversations may still send the removed portable switches; refuse
      // them explicitly instead of returning an installer path under a portable name.
      if (optionalBoolean(args, 'zip') === true || optionalBoolean(args, 'installer') === false) {
        return {
          ok: false,
          refused: 'this tool outputs only the Windows installer (<out>-setup.exe); '
            + 'folder and zip outputs are not available',
        }
      }
      // Test seam only: the model-facing tool never exposes folder or zip output.
      const folderOutput = optionalBoolean(args, '__folderOutput') === true
      try {
        const sources = resolvePublishSources(process.env, config, home())
        const result = publish({
          ...sources,
          base,
          workspace,
          workspaces: [workspace],
          functions: functionSelections,
          outputDirectory: resolveWorkspaceOutput(workspace, out),
          builtins: builtinNames,
          ...(title === undefined ? {} : { title }),
          ...(tab === undefined ? {} : { tabLabel: tab }),
          ...(group === undefined ? {} : { groupLabel: group }),
          ...(folderOutput ? { installer: false } : {}),
          force: optionalBoolean(args, 'force') === true,
        })
        return {
          ok: true,
          output: result.installerPath ?? result.outputDirectory,
          executable: baseExecutableName(base),
          functions: result.functions.map(fn => fn.name),
          builtins: result.builtins ?? [],
          ...(result.configPath === undefined ? {} : { config: result.configPath }),
          ...(result.zipPath === undefined ? {} : { zip: result.zipPath }),
          ...(result.installerPath === undefined ? {} : { installer: result.installerPath }),
        }
      }
      catch (error) {
        // A contract the request cannot meet is an answer the model can act on;
        // a deployment missing its native/Python files is a failed call.
        if (error instanceof PublishRefusalError) return { ok: false, refused: error.message }
        throw error
      }
    },
  }
}
