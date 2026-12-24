/**
 * Publishing core behind the `iam_app_publish` tool, the desktop-app publish
 * route and `dsh app publish`.
 *
 * A published desktop app is a portable folder around one of the platform's base
 * executables: the published functions are data, so publishing the second app is
 * the same file copy with a different selection. Nothing here rebuilds a
 * capability, and nothing calls a model.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  appInstallerAssociations,
  compileInstaller,
  findMakeNsis,
  installerIdentity,
} from './installer.js'

/** A request the publisher refuses; the tool returns it as a value. */
export class PublishRefusalError extends Error {}

/** The deployment does not provide what publishing needs; the call failed. */
export class PublishUnavailableError extends Error {}

/** The native program a published app is built around. */
export type AppBase = 'drawing' | 'mining' | 'architecture' | 'civil'

/** The function metadata schema a published function must carry. */
export const FUNCTION_SCHEMA = 'iax.frozen-function/1'

const here = dirname(fileURLToPath(import.meta.url))
/** This package's own directory, in a checkout and in an installed profile alike. */
const packageRoot = resolve(here, '..')

/**
 * The functional icon keys both the publisher and the native ribbon know.
 *
 * A published workflow ships no artwork, so its mark is generated from what it
 * does: the publisher writes one of these keys into `iam-app.json` and the
 * native host draws the matching pictogram.  `flow` is the generic fallback.
 */
export type WorkflowIcon =
  | 'flow' | 'import' | 'export' | 'render' | 'report'
  | 'compute' | 'cube' | 'layers' | 'section' | 'search' | 'check'

/**
 * Pick a functional icon key from a workflow's name and title.
 *
 * The keyword order is intentional and mirrors the native classifier: a
 * capability described as importing drawings is an import even though the
 * drawings are also a section-kind word. The inputs match the function's own
 * generated icon, so the ribbon and the Harness sidebar show the same mark.
 */
export function semanticIcon(name: string, title: string): WorkflowIcon {
  const text = `${name} ${title}`.toLowerCase()
  const has = (...words: string[]): boolean => words.some(word => text.includes(word))
  if (has('import', '导入', 'convert', '转换', 'parse', '读取')) return 'import'
  if (has('render', '渲染', '出图', '截图', '预览', 'png', 'image')) return 'render'
  if (has('export', '导出', 'save', '保存')) return 'export'
  if (has('report', '报告', '报表', '汇总', 'docx', 'paper', 'deliver', '交付')) return 'report'
  if (has('cube', '3d', '三维', 'model', '模型', 'mesh', '网格', 'solid', '实体')) return 'cube'
  if (has('drill', '钻孔', 'borehole', 'geolog', '地质', 'strata', '地层',
    'litholog', '岩性', 'ore', '矿体', 'block', '块段')) return 'layers'
  if (has('section', '剖面', 'contour', '等高线', 'drawing', '图纸', 'plot', '平面图')) return 'section'
  if (has('search', '查找', 'query', '查询', 'filter', '筛选', 'audit',
    '校验', 'validate', '验收', 'check', '检查')) return 'search'
  if (has('compute', '计算', 'analy', '分析', 'estimat', '估算', '评估',
    'predict', '预测', 'volume', '体积', '矿石量', '金属量')) return 'compute'
  return 'flow'
}

/** One published function, read from its store directory. */
export interface WorkflowSource {
  readonly name: string
  readonly title: string
  readonly version: string | null
  /** The directory the manifest and entry live in. */
  readonly directory: string
  readonly entry: string
  /** The evidence the publish gate verified, copied into publish.json. */
  readonly acceptanceEvidence?: Record<string, unknown>
  /** The ribbon caption; the manifest title when absent. */
  readonly label?: LocalizedLabel
  /** The generated icon key for the ribbon button. */
  readonly icon?: WorkflowIcon
  /** The ribbon group an app function belongs to, instead of the name prefix. */
  readonly group?: LocalizedLabel
}

/** One published function selected for app publishing. */
export interface FunctionSelection {
  readonly scope: 'private' | 'public'
  readonly name: string
  /** The workspace owning a private function; resolved from the call otherwise. */
  readonly workspace?: string
}

/** One ribbon group as `iam-app.json` spells it. */
export interface WorkflowGroupConfig {
  readonly label: LocalizedLabel
  readonly items: readonly {
    readonly workflow: string
    readonly label: LocalizedLabel
    readonly icon?: WorkflowIcon
  }[]
}

/**
 * A ribbon caption that may be one string or one per interface language.  The
 * native host picks by its own language setting; a plain string is used for
 * both, which is what a workflow name wants.
 */
export type LocalizedLabel = string | { readonly en: string; readonly zh: string }

/**
 * A deterministic capability the publisher can add to the ribbon.
 *
 * A published app has no Node and no Harness, so a plugin's host code cannot
 * ship.  A plugin whose work is a native executable can: this catalog names the
 * executable(s), and `functions/<id>/` holds the manifest and Python program
 * that drive them.  The program is emitted as a workflow, so the app's
 * existing dialog, bridge runner and publish receipt cover it unchanged.
 */
export interface AppFunction {
  readonly id: string
  readonly label: LocalizedLabel
  readonly group: LocalizedLabel
  readonly icon: WorkflowIcon
  /** Native tool stems that must travel beside the app executable. */
  readonly executables: readonly string[]
}

/** The app functions this publisher ships today. */
export const APP_FUNCTIONS: readonly AppFunction[] = [
  {
    id: 'import-document',
    label: { en: 'Import', zh: '导入' },
    group: { en: 'Tools', zh: '工具' },
    icon: 'import',
    executables: ['IamImportTool', 'IaxDwgTool', 'IaxDxfTool', 'IaxMiningDataImportTool'],
  },
  {
    id: 'render-document',
    label: { en: 'Render', zh: '渲染' },
    group: { en: 'Tools', zh: '工具' },
    icon: 'render',
    executables: ['IamNativeHeadlessMining'],
  },
]

/** `iam-app.json`, the file the native host reads beside the executable. */
export interface AppConfig {
  readonly schemaVersion: number
  readonly title: string
  readonly workflows: string
  readonly workspace: string
  readonly python: string
  readonly bridge: string
  readonly pythonPath: readonly string[]
  readonly timeoutSeconds: number
  readonly tabs: readonly { readonly label: LocalizedLabel; readonly groups: readonly WorkflowGroupConfig[] }[]
}

export interface PublishOptions {
  readonly base: AppBase
  readonly nativeDirectory: string
  /** The workspace the publish output and lock live in. */
  readonly workspace: string
  /** The public function store root. */
  readonly publicRoot: string
  /** Workspaces whose `.iax/functions` private stores are searched. */
  readonly workspaces?: readonly string[]
  /** Published functions to ship, in ribbon order. */
  readonly functions?: readonly (FunctionSelection | string)[]
  readonly outputDirectory: string
  /** A portable Python install directory; copied whole into `python-runtime/`. */
  readonly pythonDirectory: string
  readonly bridgePath: string
  /** Directory holding `iam_algorithms/`. */
  readonly algorithmsRoot: string
  /** Directory holding `iam/`. */
  readonly iamRoot: string
  readonly fontsDirectory?: string
  readonly resourceDirectory?: string
  /** Built-in app functions from {@link APP_FUNCTIONS}, emitted as workflows. */
  readonly builtins?: readonly string[]
  readonly title?: string
  readonly tabLabel?: string
  readonly groupLabel?: string
  /** Also write `<out>.zip` for a folder publish; needs `installer: false`. */
  readonly zip?: boolean
  /** Output only the Windows installer (`<out>-setup.exe`); defaults to true on Windows. */
  readonly installer?: boolean
  /** Explicit makensis.exe path; the publisher resolves one when omitted. */
  readonly makensis?: string
  readonly force?: boolean
  /** How long to wait for another capability operation in this workspace (tests use a short value). */
  readonly lockTimeoutMs?: number
}

export interface PublishResult {
  /** The published app folder; absent when the installer is the only output. */
  readonly outputDirectory?: string
  /** `iam-app.json` in the published folder; absent when the installer is the only output. */
  readonly configPath?: string
  /** The published functions shipped, in ribbon order. */
  readonly functions: readonly WorkflowSource[]
  /** The built-in app functions emitted beside the published functions. */
  readonly builtins?: readonly string[]
  readonly zipPath?: string
  readonly installerPath?: string
}

/** Deployment-varying inputs; the environment fills whatever a row does not. */
export interface PublishConfig {
  readonly nativeDir?: string
  readonly fonts?: string
  readonly resource?: string
  readonly bridge?: string
  readonly algorithms?: string
  readonly iam?: string
  /** A portable Python directory, or an interpreter inside one. */
  readonly python?: string
  /** The NSIS compiler used to build the Windows installer. */
  readonly makensis?: string
  /** Where public functions live; else `$IAX_FUNCTIONS_DIR`, else `<home>/iax/functions`. */
  readonly publicRoot?: string
}

/** The directories one publish copies from. */
export interface PublishSources {
  readonly nativeDirectory: string
  readonly pythonDirectory: string
  readonly bridgePath: string
  readonly algorithmsRoot: string
  readonly iamRoot: string
  readonly fontsDirectory: string
  readonly resourceDirectory: string
  readonly publicRoot: string
  /** Resolved NSIS compiler, when one is available. */
  readonly makensis?: string
}

/** The native executable a base names, on this host. */
export function baseExecutableName(base: AppBase): string {
  const stems: Record<AppBase, string> = {
    drawing: 'IaxDrawing',
    mining: 'IamMining',
    architecture: 'IaaArchitecture',
    civil: 'IacCivil',
  }
  const stem = stems[base]
  return process.platform === 'win32' ? `${stem}.exe` : stem
}

/** The companion viewer(s) that travel beside a base executable. */
export function companionExecutables(base: AppBase): AppBase[] {
  if (base === 'drawing') return ['mining']
  if (base === 'mining') return ['drawing']
  // Architecture and Civil share the 2D Drawing viewer for .iaxp results.
  return ['drawing']
}

/** A companion native tool's file name on this host. */
function toolExecutableName(stem: string): string {
  return process.platform === 'win32' ? `${stem}.exe` : stem
}

/** The interpreter layouts a portable runtime may use, relative to its root. */
const PYTHON_LAYOUTS: readonly (readonly string[])[] = [
  ['python.exe'],
  ['bin', 'python.exe'],
  ['bin', 'python3'],
  ['bin', 'python3.exe'],
]

/** The layout of the interpreter a runtime root carries, or undefined. */
function pythonLayout(root: string): readonly string[] | undefined {
  return PYTHON_LAYOUTS.find(layout => existsSync(join(root, ...layout)))
}

function requireFile(path: string, what: string): void {
  if (!existsSync(path)) throw new PublishUnavailableError(`${what} is missing: ${path}`)
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * The platform's program hash: UTF-8 source text with newlines normalized.
 *
 * The forge records this hash in `source_sha256`; hashing the file's bytes
 * would call every Windows-packaged workflow changed because `write_text` stores
 * CRLF while the bridge reads with universal newlines.
 */
function workflowSourceSha256(path: string): string {
  const text = readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** The descriptor version the native host understands. */
export const APP_SCHEMA_VERSION = 1

/** The input kinds the native dialog draws. Mirrors the forge's kind list. */
const SUPPORTED_INPUT_KINDS = new Set([
  'path', 'resource-id', 'enum', 'number', 'list', 'material-label', 'boolean', 'text',
])

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPlaceholder(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase().startsWith('todo:')
}

function requireText(problems: string[], where: string, value: unknown): void {
  if (typeof value !== 'string' || value.trim().length === 0) problems.push(`${where} is empty`)
  else if (isPlaceholder(value)) problems.push(`${where} is still a TODO placeholder`)
}

function validateInputs(
  problems: string[],
  where: string,
  value: unknown,
  required: boolean,
  names: Set<string>,
): void {
  if (value === undefined) return
  if (!Array.isArray(value)) {
    problems.push(`${where} must be an array`)
    return
  }
  value.forEach((entry: unknown, index: number) => {
    const at = `${where}[${index}]`
    if (!isObject(entry)) {
      problems.push(`${at} must be an object`)
      return
    }
    const name = entry.name
    if (typeof name !== 'string' || name.trim().length === 0) problems.push(`${at}.name is empty`)
    else if (names.has(name)) problems.push(`${at}.name "${name}" is repeated`)
    else names.add(name)
    const kind = entry.kind
    if (typeof kind !== 'string' || !SUPPORTED_INPUT_KINDS.has(kind)) {
      problems.push(`${at}.kind "${String(kind)}" is not one the dialog draws`)
    }
    requireText(problems, `${at}.means`, entry.means)
    if (required) requireText(problems, `${at}.refused_when`, entry.refused_when)
    if (entry.why_not_inferred !== undefined)
      requireText(problems, `${at}.why_not_inferred`, entry.why_not_inferred)
    const choices = entry.choices
    if (kind === 'enum' && (!Array.isArray(choices) || choices.length === 0))
      problems.push(`${at}.choices is empty for an enum`)
    if (choices !== undefined) {
      if (!Array.isArray(choices) || choices.length === 0)
        problems.push(`${at}.choices must be a non-empty array`)
      else if (!(choices as unknown[]).every(choice => typeof choice === 'string' && choice.length > 0))
        problems.push(`${at}.choices must be non-empty strings`)
    }
  })
}

/**
 * What the dialog needs in order not to be a dead form.
 *
 * The forge's full validator is the real gate at packaging time; this is the
 * publisher's narrower one: title and answers, a label for every input, the
 * refusal a required input can raise, choices for an enum, and only kinds the
 * app draws.  It refuses rather than publishes a dialog with blank help or a
 * combo nobody can answer.  Empty `steps`/`resume`-style optionals are fine.
 */
export function validateManifest(name: string, manifest: Record<string, unknown>): string[] {
  const problems: string[] = []
  requireText(problems, 'title', manifest.title)
  requireText(problems, 'answers', manifest.answers)
  if (manifest.inputs !== undefined) {
    if (!isObject(manifest.inputs)) problems.push('inputs must be an object')
    else {
      const names = new Set<string>()
      validateInputs(problems, 'inputs.required', manifest.inputs.required, true, names)
      validateInputs(problems, 'inputs.optional', manifest.inputs.optional, false, names)
    }
  }
  return problems.map(problem => `workflow ${name}: ${problem}`)
}

/**
 * Refuse to ship a capability whose declared acceptance was never checked.
 *
 * Packaging a capability with `acceptance_checks` records the result it evaluated and each
 * verdict; publishing is the last point at which the result is still in this
 * workspace, so the hash is verified here rather than trusted from the
 * manifest.  Capabilities with no checks keep publishing: this gate is for the
 * claims a manifest actually makes, not for adding a requirement the contract
 * never declared.
 */
function requireAcceptanceEvidence(workspace: string | undefined, name: string, manifest: Record<string, unknown>): void {
  const checks = manifest.acceptance_checks
  if (checks === undefined) return
  if (!Array.isArray(checks) || checks.length === 0) {
    throw new PublishRefusalError(
      `capability package ${name}: acceptance_checks must be a non-empty list; package it again`,
    )
  }
  for (const check of checks) {
    if (!isObject(check) || typeof check.id !== 'string' || check.id.length === 0
        || typeof check.assert !== 'string' || check.assert.trim().length === 0) {
      throw new PublishRefusalError(
        `capability package ${name}: an acceptance check needs a non-empty id and assert; package it again`,
      )
    }
  }
  const evidence = manifest.acceptance_evidence
  if (!isObject(evidence)) {
    throw new PublishRefusalError(
      `capability package ${name} declares acceptance_checks but records no acceptance_evidence; `
      + 'package it again before publishing',
    )
  }
  if (evidence.passed !== true) {
    throw new PublishRefusalError(
      `capability package ${name}: the acceptance evidence does not record a passing result; package it again`,
    )
  }
  const declaredIds = checks
    .filter(isObject)
    .map(check => (typeof check.id === 'string' ? check.id : ''))
  const verdicts = evidence.checks
  if (!Array.isArray(verdicts) || verdicts.length === 0) {
    throw new PublishRefusalError(
      `capability package ${name}: the acceptance evidence records no verdicts; package it again`,
    )
  }
  const evidenceIds: string[] = []
  for (const verdict of verdicts) {
    if (!isObject(verdict) || typeof verdict.id !== 'string' || verdict.id.length === 0) {
      throw new PublishRefusalError(
        `capability package ${name}: the acceptance evidence carries a verdict without an id; package it again`,
      )
    }
    if (verdict.pass !== true) {
      throw new PublishRefusalError(
        `capability package ${name}: acceptance check '${verdict.id}' did not pass; package it again`,
      )
    }
    evidenceIds.push(verdict.id)
  }
  if (evidenceIds.join('\u0000') !== declaredIds.join('\u0000')) {
    throw new PublishRefusalError(
      `capability package ${name}: the acceptance evidence names checks ${evidenceIds.join(', ')} `
      + `but the manifest declares ${declaredIds.join(', ')}; package it again`,
    )
  }
  const result = evidence.result
  if (!isObject(result)
      || typeof result.path !== 'string' || result.path.length === 0
      || typeof result.sha256 !== 'string' || result.sha256.length === 0) {
    throw new PublishRefusalError(
      `capability package ${name}: the acceptance evidence must name the result path and its sha256; `
      + 'package it again',
    )
  }
  if (workspace === undefined) return
  const root = realpathSync(workspace)
  let candidate: string
  try {
    candidate = realpathSync(resolve(root, result.path))
  }
  catch {
    throw new PublishRefusalError(
      `capability package ${name}: the acceptance result is missing: ${result.path}; package it again`,
    )
  }
  if (leaves(relative(root, candidate))) {
    throw new PublishRefusalError(
      `workflow ${name}: the acceptance result escapes the workspace: ${result.path}`,
    )
  }
  let digest: string
  try {
    digest = sha256(candidate)
  }
  catch {
    throw new PublishRefusalError(
      `capability package ${name}: the acceptance result cannot be read: ${result.path}; package it again`,
    )
  }
  if (digest !== result.sha256) {
    throw new PublishRefusalError(
      `capability package ${name}: the acceptance result changed after packaging: ${result.path}; `
      + 'package it again before publishing',
    )
  }
}

/** A function name is one path component, as the function store requires. */
export function isValidFunctionName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && value === value.trim() && value !== '.' && value !== '..' && !value.startsWith('.')
    && !/[:/\\\0\r\n\t]/.test(value)
}

/** Where public functions live on this deployment. */
export function resolvePublicFunctionsRoot(
  config: PublishConfig = {},
  home?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const configured = config.publicRoot || environment.IAX_FUNCTIONS_DIR
  if (configured) return resolve(configured)
  const base = home || environment.DSH_HOME || join(homedir(), '.dsh')
  return join(base, 'iax', 'functions')
}

/** Where one workspace's private functions live. */
export function resolvePrivateFunctionsRoot(workspace: string): string {
  return join(workspace, '.iax', 'functions')
}

interface StoredFunctionInfo {
  readonly scope: 'private' | 'public'
  readonly name: string
  readonly workspace?: string
  readonly directory: string
  readonly title: string
  readonly answers: string
  readonly entry: string
  readonly publisher: Record<string, unknown>
  readonly manifest: Record<string, unknown>
}

type StoredFunctionRead =
  | { readonly ok: true; readonly info: StoredFunctionInfo }
  | { readonly ok: false; readonly reason: string }

/**
 * Validate one function store directory.  The store is the publication
 * gate; this rechecks the metadata schema, manifest contract and source hash
 * so a half-copied or edited function cannot ship.
 */
function readStoredFunction(
  scope: 'private' | 'public',
  name: string,
  directory: string,
  workspace?: string,
): StoredFunctionRead {
  if (!isValidFunctionName(name)) return { ok: false, reason: `"${name}" is not a function name` }
  const functionPath = join(directory, 'function.json')
  const manifestPath = join(directory, 'manifest.json')
  if (!existsSync(functionPath) || !existsSync(manifestPath)) {
    return { ok: false, reason: `no function.json and manifest.json in ${directory}` }
  }
  let metadata: unknown
  let manifest: unknown
  try {
    metadata = JSON.parse(readFileSync(functionPath, 'utf8'))
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  }
  catch (error) {
    return { ok: false, reason: `function.json or manifest.json is not JSON (${String(error)})` }
  }
  if (!isObject(metadata)) return { ok: false, reason: 'function.json must be a JSON object' }
  if (metadata.schema !== FUNCTION_SCHEMA) {
    return { ok: false, reason: `function.json schema is not ${FUNCTION_SCHEMA}` }
  }
  if (metadata.name !== name || metadata.scope !== scope) {
    return { ok: false, reason: `function.json names ${String(metadata.scope)}:${String(metadata.name)}, not ${scope}:${name}` }
  }
  if (scope === 'private') {
    let matches = false
    if (typeof metadata.workspace === 'string' && typeof workspace === 'string') {
      try {
        matches = realpathSync(metadata.workspace) === realpathSync(workspace)
      }
      catch {
        matches = false
      }
    }
    if (!matches) return { ok: false, reason: 'function.json belongs to a different workspace' }
  }
  if (!isObject(manifest)) return { ok: false, reason: 'manifest.json must be a JSON object' }
  if (manifest.status === 'draft') return { ok: false, reason: 'it is a draft; package the capability before publishing' }
  if (manifest.name !== undefined && manifest.name !== name) {
    return { ok: false, reason: 'the manifest name must match the function name' }
  }
  const problems = validateManifest(name, manifest)
  if (problems.length > 0) return { ok: false, reason: problems.join('; ') }
  const entry = typeof manifest.entry === 'string' && manifest.entry.length > 0 ? manifest.entry : 'workflow.py'
  const entryPath = resolve(directory, entry)
  if (leaves(relative(directory, entryPath))) {
    return { ok: false, reason: `entry ${entry} escapes its directory` }
  }
  try {
    if (!statSync(entryPath, { throwIfNoEntry: false })?.isFile()) {
      return { ok: false, reason: `entry ${entry} is missing or is not a regular file` }
    }
    const expectedSource = manifest.source_sha256
    if (typeof expectedSource === 'string' && expectedSource.length > 0
        && workflowSourceSha256(entryPath) !== expectedSource) {
      return { ok: false, reason: 'the program changed after it was packaged; package the capability again before publishing' }
    }
  }
  catch (error) {
    return { ok: false, reason: `entry ${entry} could not be read: ${String(error)}` }
  }
  try {
    requireAcceptanceEvidence(workspace, name, manifest)
  }
  catch (error) {
    if (!(error instanceof PublishRefusalError)) throw error
    return { ok: false, reason: error.message }
  }
  const title = typeof metadata.title === 'string' && metadata.title.length > 0
    ? metadata.title
    : typeof manifest.title === 'string' && manifest.title.length > 0 ? manifest.title : name
  const answers = typeof metadata.answers === 'string' && metadata.answers.length > 0
    ? metadata.answers
    : typeof manifest.answers === 'string' ? manifest.answers : ''
  return {
    ok: true,
    info: {
      scope,
      name,
      ...(workspace === undefined ? {} : { workspace }),
      directory,
      title,
      answers,
      entry,
      publisher: metadata,
      manifest,
    },
  }
}

function candidateId(scope: 'private' | 'public', name: string, workspace?: string): string {
  return scope === 'private' && workspace !== undefined
    ? `${scope}:${name}@${workspace}`
    : `${scope}:${name}`
}

/** One published function offered to a caller selecting what ships. */
export interface SelectionFunction {
  readonly id: string
  readonly scope: 'private' | 'public'
  readonly name: string
  readonly title: string
  readonly workspace?: string
  /** Only a readable, validated function can be published. */
  readonly publishable: boolean
  readonly reason?: string
}

/** One built-in app function offered beside the published functions. */
export interface SelectionBuiltin {
  readonly id: string
  readonly title: string
  readonly label: LocalizedLabel
}

/** List the functions in the public store and the given private stores. */
export function listStoredFunctions(options: {
  readonly publicRoot: string
  readonly workspaces?: readonly string[]
  readonly warnings?: string[]
}): SelectionFunction[] {
  const warnings = options.warnings ?? []
  const items: SelectionFunction[] = []
  const scan = (root: string, scope: 'private' | 'public', workspace?: string): void => {
    if (!existsSync(root)) return
    let entries: string[]
    try {
      entries = readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && isValidFunctionName(entry.name))
        .map(entry => entry.name)
        .sort()
    }
    catch (error) {
      warnings.push(`${scope} store could not be read: ${String(error)}`)
      return
    }
    for (const name of entries) {
      const directory = join(root, name)
      const read = readStoredFunction(scope, name, directory, workspace)
      if (read.ok) {
        items.push({
          id: candidateId(scope, name, workspace),
          scope,
          name,
          title: read.info.title,
          ...(workspace === undefined ? {} : { workspace }),
          publishable: true,
        })
      }
      else {
        items.push({
          id: candidateId(scope, name, workspace),
          scope,
          name,
          title: name,
          ...(workspace === undefined ? {} : { workspace }),
          publishable: false,
          reason: read.reason,
        })
      }
    }
  }
  for (const workspace of [...new Set((options.workspaces ?? []).map(path => resolve(path)))]) {
    scan(resolvePrivateFunctionsRoot(workspace), 'private', workspace)
  }
  scan(options.publicRoot, 'public')
  items.sort((left, right) => {
    if (left.scope !== right.scope) return left.scope === 'private' ? -1 : 1
    const leftWorkspace = left.workspace ?? ''
    const rightWorkspace = right.workspace ?? ''
    return leftWorkspace.localeCompare(rightWorkspace)
      || left.title.localeCompare(right.title) || left.name.localeCompare(right.name)
  })
  return items
}

/**
 * Resolve the selected published functions from their stores.
 *
 * Order is the caller's: a ribbon whose buttons move between publishes is a
 * ribbon nobody learns.  Private selections resolve in the workspace the
 * selection names, else this workspace, else the one workspace that holds it.
 */
export function resolveFunctionSources(
  selections: readonly (FunctionSelection | string)[],
  options: {
    readonly publicRoot: string
    readonly workspace: string
    readonly workspaces?: readonly string[]
  },
): WorkflowSource[] {
  const knownWorkspaces = [...new Set([
    resolve(options.workspace),
    ...(options.workspaces ?? []).map(path => resolve(path)),
  ])]
  const sources: WorkflowSource[] = []
  const seen = new Set<string>()
  for (const raw of selections) {
    let scope: 'private' | 'public'
    let name: string
    let explicitWorkspace: string | undefined
    if (typeof raw === 'string') {
      const match = /^(private|public):(.+)$/.exec(raw)
      if (match === null) {
        throw new PublishRefusalError(
          `"${raw}" is not a function reference; use public:<name> or private:<name>`,
        )
      }
      scope = match[1] as 'private' | 'public'
      name = match[2] as string
    }
    else {
      if (raw.scope !== 'private' && raw.scope !== 'public') {
        throw new PublishRefusalError('a function selection scope must be private or public')
      }
      scope = raw.scope
      name = raw.name
      if (raw.workspace !== undefined && raw.workspace !== '') explicitWorkspace = resolve(raw.workspace)
    }
    if (!isValidFunctionName(name)) {
      throw new PublishRefusalError(`"${name}" is not a function name; names are single path components`)
    }
    if (seen.has(name)) {
      throw new PublishRefusalError(`two selected functions are named "${name}"; a published app needs one workflow name`)
    }
    let directory: string
    let workspace: string | undefined
    if (scope === 'public') {
      directory = join(options.publicRoot, name)
      if (!existsSync(join(directory, 'function.json'))) {
        throw new PublishRefusalError(`no public function named "${name}" in ${options.publicRoot}`)
      }
    }
    else {
      let resolved: string | undefined
      if (explicitWorkspace !== undefined) {
        if (!existsSync(join(resolvePrivateFunctionsRoot(explicitWorkspace), name, 'function.json'))) {
          throw new PublishRefusalError(
            `no private function named "${name}" in workspace ${explicitWorkspace}`,
          )
        }
        resolved = explicitWorkspace
      }
      else {
        if (existsSync(join(resolvePrivateFunctionsRoot(options.workspace), name, 'function.json'))) {
          resolved = resolve(options.workspace)
        }
        else {
          const matches = knownWorkspaces
            .filter(candidate => candidate !== resolve(options.workspace))
            .filter(candidate =>
              existsSync(join(resolvePrivateFunctionsRoot(candidate), name, 'function.json')))
          if (matches.length === 0) {
            throw new PublishRefusalError(`no private function named "${name}" in the selected workspace(s)`)
          }
          if (matches.length > 1) {
            throw new PublishRefusalError(
              `private function "${name}" exists in ${matches.length} workspaces; name its workspace in the selection`,
            )
          }
          resolved = matches[0] as string
        }
      }
      workspace = resolved
      directory = join(resolvePrivateFunctionsRoot(workspace), name)
    }
    const read = readStoredFunction(scope, name, directory, workspace)
    if (!read.ok) {
      throw new PublishRefusalError(`function ${scope}:${name} cannot be published: ${read.reason}`)
    }
    seen.add(name)
    sources.push({
      name,
      title: read.info.title,
      version: typeof read.info.manifest.version === 'string'
        ? read.info.manifest.version
        : typeof read.info.publisher.version === 'string' ? read.info.publisher.version : null,
      directory,
      entry: read.info.entry,
      icon: semanticIcon(name, read.info.title),
      ...(isObject(read.info.manifest.acceptance_evidence)
        ? { acceptanceEvidence: read.info.manifest.acceptance_evidence }
        : {}),
    })
  }
  return sources
}

/**
 * Group workflows for the ribbon.
 *
 * A capability name is `<domain>-<stage>` (CapabilityForge's D11), so the text
 * before the last hyphen is the domain a ribbon group is named after.  An app
 * function names its group (they share one), and an explicit group label
 * overrides all of it and puts everything in one group.
 */
export function groupWorkflows(sources: readonly WorkflowSource[], groupLabel?: string): WorkflowGroupConfig[] {
  // The manifest title is the human caption; the workflow name is only the id.
  const items = sources.map(source => ({
    workflow: source.name,
    label: source.label ?? (source.title.length > 0 ? source.title : source.name),
    ...(source.icon === undefined ? {} : { icon: source.icon }),
  }))
  if (groupLabel !== undefined && groupLabel.length > 0) return [{ label: groupLabel, items }]
  type Group = {
    label: LocalizedLabel
    items: { workflow: string; label: LocalizedLabel; icon?: WorkflowIcon }[]
  }
  const groups = new Map<string, Group>()
  sources.forEach((source, index) => {
    const item = items[index]!
    let label: LocalizedLabel
    let key: string
    if (source.group !== undefined) {
      label = source.group
      key = `group:${JSON.stringify(label)}`
    } else {
      const dash = source.name.lastIndexOf('-')
      label = dash > 0 ? source.name.slice(0, dash) : '流程'
      key = `name:${label}`
    }
    const group = groups.get(key)
    if (group === undefined) groups.set(key, { label, items: [item] })
    else group.items.push(item)
  })
  return [...groups.values()]
}

/** The selected built-in app functions, in the caller's order, without repeats. */
function resolveBuiltins(names: readonly string[] | undefined): AppFunction[] {
  const selected: AppFunction[] = []
  for (const name of names ?? []) {
    const spec = APP_FUNCTIONS.find(candidate => candidate.id === name)
    if (spec === undefined) {
      throw new PublishRefusalError(
        `unknown built-in app function "${name}"; this publisher ships `
        + APP_FUNCTIONS.map(candidate => candidate.id).join(', '),
      )
    }
    if (!selected.includes(spec)) selected.push(spec)
  }
  return selected
}

/**
 * Copy one app function's workflow into the staging folder.
 *
 * The publisher's own data is not a packaged capability and carries no evidence,
 * but the runtime and the receipt both verify it like a packaged function:
 * the manifest names the function and records the program hash the bridge
 * verifies before running it.
 */
function materializeAppFunction(spec: AppFunction, build: string): WorkflowSource {
  const template = join(packageRoot, 'functions', spec.id)
  const manifestPath = join(template, 'manifest.json')
  const programPath = join(template, 'workflow.py')
  requireFile(manifestPath, `the ${spec.id} app function manifest`)
  requireFile(programPath, `the ${spec.id} app function program`)
  let manifest: Record<string, unknown>
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  }
  catch (error) {
    throw new PublishUnavailableError(`the ${spec.id} app function manifest is not JSON (${String(error)})`)
  }
  const problems = validateManifest(spec.id, manifest)
  if (problems.length > 0) throw new PublishUnavailableError(problems.join('\n'))
  const destination = join(build, 'workflows', spec.id)
  copyDirectory(template, destination)
  manifest.name = spec.id
  manifest.source_sha256 = workflowSourceSha256(programPath)
  writeFileSync(join(destination, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return {
    name: spec.id,
    title: typeof manifest.title === 'string' && manifest.title.length > 0 ? manifest.title : spec.id,
    version: null,
    directory: destination,
    entry: 'workflow.py',
    label: spec.label,
    icon: spec.icon,
    group: spec.group,
  }
}

/** The built-in app functions a caller can choose to ship. */
export function selectionBuiltins(): SelectionBuiltin[] {
  return APP_FUNCTIONS.map((spec) => {
    let title = spec.id
    try {
      const manifest = JSON.parse(
        readFileSync(join(packageRoot, 'functions', spec.id, 'manifest.json'), 'utf8'),
      ) as Record<string, unknown>
      if (typeof manifest.title === 'string' && manifest.title.length > 0) title = manifest.title
    }
    catch (_missingTemplate) {
      // The publisher's own template is missing or broken; the id still names
      // the function, and publishing it will report the real problem.
    }
    return { id: spec.id, title, label: spec.label }
  })
}

/**
 * What can be published, for a call that named no selection.
 *
 * The published functions come from the public store and every known workspace's
 * private store; a broken one is listed with its reason so the caller can tell
 * the user what is wrong instead of hiding it.
 */
export function discoverPublishSelection(options: {
  readonly publicRoot: string
  readonly workspace: string
  readonly workspaces?: readonly string[]
}): {
  readonly functions: readonly SelectionFunction[]
  readonly builtins: readonly SelectionBuiltin[]
} {
  const functions = listStoredFunctions({
    publicRoot: options.publicRoot,
    workspaces: [...(options.workspaces ?? []), options.workspace],
  })
  return { functions, builtins: selectionBuiltins() }
}

/** The default window and installer title for a base executable. */
export function defaultAppTitle(base: AppBase): string {
  const names: Record<AppBase, string> = {
    drawing: 'Drawing',
    mining: 'Mining',
    architecture: 'Architecture',
    civil: 'Civil',
  }
  return `${names[base]} 工作台`
}

/** The `iam-app.json` record, separated from the copying so it can be tested. */
export function buildAppConfig(
  sources: readonly WorkflowSource[],
  options: {
    readonly base: AppBase
    readonly python: string
    readonly title?: string
    readonly tabLabel?: string
    readonly groupLabel?: string
  },
): AppConfig {
  return {
    schemaVersion: APP_SCHEMA_VERSION,
    title: options.title ?? defaultAppTitle(options.base),
    workflows: 'workflows',
    workspace: 'workspace',
    python: options.python,
    bridge: 'python/bridge.py',
    pythonPath: ['python/vendor'],
    timeoutSeconds: 1800,
    tabs: [{
      label: options.tabLabel ?? { en: 'Capabilities', zh: '能力' },
      groups: groupWorkflows(sources, options.groupLabel),
    }],
  }
}

type CopyFilter = (relativePath: string, isDirectory: boolean) => boolean

/** Skip the bytecode cache every Python package may carry; it is regenerated on demand. */
export const skipPythonBytecode: CopyFilter = (relativePath, isDirectory) => {
  const name = relativePath.split('/').pop() ?? ''
  return isDirectory ? name === '__pycache__' : name.endsWith('.pyc')
}

function copyDirectory(source: string, destination: string, skip?: CopyFilter): void {
  mkdirSync(destination, { recursive: true })
  const visit = (from: string, to: string, relativePath: string): void => {
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const path = relativePath === '' ? entry.name : `${relativePath}/${entry.name}`
      if (skip !== undefined && skip(path, entry.isDirectory())) continue
      const sourcePath = join(from, entry.name)
      const targetPath = join(to, entry.name)
      if (entry.isDirectory()) {
        mkdirSync(targetPath, { recursive: true })
        visit(sourcePath, targetPath, path)
      }
      else if (entry.isFile()) {
        cpSync(sourcePath, targetPath)
      }
      else if (entry.isSymbolicLink()) {
        cpSync(sourcePath, targetPath, { recursive: true })
      }
    }
  }
  visit(source, destination, '')
}

/**
 * Parts of a portable CPython install that no workflow runs: interpreter test
 * suites and stub modules, GUI/IDLE/turtle tooling, docs, headers and the venv
 * bootstrap.  The standard library and any third-party packages stay whole.
 */
export const skipPythonRuntimeExtras: CopyFilter = (relativePath, isDirectory) => {
  const parts = relativePath.split('/')
  const name = parts[parts.length - 1] ?? ''
  if (isDirectory) {
    if (name === '__pycache__') return true
    const parent = parts.length >= 2 ? parts[parts.length - 2] ?? '' : ''
    if (parent.startsWith('python3.')) {
      return name === 'test' || name === 'tests' || name === 'idlelib' || name === 'tkinter'
        || name === 'turtledemo' || name === 'ensurepip' || name === 'lib2to3'
        || name === 'pydoc_data' || name === 'venv' || name.startsWith('config-')
    }
    if (parts.length === 1) {
      return name === 'Doc' || name === 'Tools' || name === 'Include' || name === 'Scripts'
    }
    return false
  }
  if (name.toLowerCase().endsWith('.pdb')) return true
  if (parts.includes('lib-dynload')) {
    return name.startsWith('_test') || name.startsWith('_ctypes_test') || name.startsWith('xxlimited')
  }
  return false
}

/**
 * DLLs the native host or a view loads by name at runtime instead of through
 * its PE import table: the Vulkan device module, the drawing grip module and
 * the two C bindings the `iam` Python package loads with ctypes.
 */
const RUNTIME_DYNAMIC_DLLS = ['IAXVulkan.dll', 'IAXGripPoints.dll', 'IamC.dll', 'IAXDrawingDraft.dll']

interface PeSection
{
  readonly va: number
  readonly raw: number
  readonly rawSize: number
}

/**
 * Read the DLL names a PE image imports, or null when the file is not a PE this
 * parser understands.  Only the import name table is read; the publisher uses
 * it to walk the dependency closure of the executables it ships.
 * @param file - PE image path (exe, dll or pyd).
 * @returns Lower-cased imported DLL names, or null when unreadable/not PE.
 */
export function readPeImportedDlls(file: string): string[] | null {
  let buffer: Buffer
  try {
    buffer = readFileSync(file)
  }
  catch {
    return null
  }
  if (buffer.length < 64 || buffer[0] !== 0x4d || buffer[1] !== 0x5a) return null
  const peOffset = buffer.readUInt32LE(0x3c)
  if (peOffset + 24 > buffer.length || buffer.readUInt32LE(peOffset) !== 0x00004550) return null
  const coff = peOffset + 4
  const sectionCount = buffer.readUInt16LE(coff + 2)
  const optionalSize = buffer.readUInt16LE(coff + 16)
  const optional = coff + 20
  if (optional + optionalSize > buffer.length || optionalSize < 96) return null
  const magic = buffer.readUInt16LE(optional)
  let directories: number
  let countOffset: number
  if (magic === 0x10b) {
    directories = optional + 96
    countOffset = optional + 92
  }
  else if (magic === 0x20b) {
    if (optionalSize < 112) return null
    directories = optional + 112
    countOffset = optional + 108
  }
  else {
    return null
  }
  const directoryCount = buffer.readUInt32LE(countOffset)
  if (directoryCount < 2 || directories + 16 > buffer.length) return null
  const sections: PeSection[] = []
  const sectionTable = optional + optionalSize
  for (let index = 0; index < sectionCount; index += 1) {
    const at = sectionTable + index * 40
    if (at + 40 > buffer.length) break
    sections.push({
      va: buffer.readUInt32LE(at + 12),
      rawSize: buffer.readUInt32LE(at + 16),
      raw: buffer.readUInt32LE(at + 20),
    })
  }
  const offsetOf = (rva: number): number | undefined => {
    for (const section of sections) {
      if (rva >= section.va && rva - section.va < section.rawSize) {
        return section.raw + (rva - section.va)
      }
    }
    return undefined
  }
  // Data directory index 1 is the import table (index 0 is exports).
  const importRva = buffer.readUInt32LE(directories + 8)
  if (importRva === 0) return []
  const table = offsetOf(importRva)
  if (table === undefined) return []
  const names = new Set<string>()
  for (let index = 0; index < 4096; index += 1) {
    const at = table + index * 20
    if (at + 20 > buffer.length) break
    const originalFirstThunk = buffer.readUInt32LE(at)
    const timeDateStamp = buffer.readUInt32LE(at + 4)
    const forwarderChain = buffer.readUInt32LE(at + 8)
    const nameRva = buffer.readUInt32LE(at + 12)
    const firstThunk = buffer.readUInt32LE(at + 16)
    if (originalFirstThunk === 0 && timeDateStamp === 0 && forwarderChain === 0
      && nameRva === 0 && firstThunk === 0) break
    if (nameRva === 0) continue
    const start = offsetOf(nameRva)
    if (start === undefined) continue
    let end = start
    while (end < buffer.length && buffer[end] !== 0 && end - start < 260) end += 1
    const name = buffer.subarray(start, end).toString('ascii').trim()
    if (name.length > 0) names.add(name.toLowerCase())
  }
  return [...names]
}

/** Native executables and DLLs a workflow package ships (e.g. `bin/IaxReportTool.exe`). */
function workflowNativeBinaries(directory: string): string[] {
  const found: string[] = []
  const pending = [directory]
  while (pending.length > 0) {
    const current = pending.pop()
    if (current === undefined) break
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name !== '__pycache__' && entry.name !== '.git') pending.push(join(current, entry.name))
      }
      else if (entry.isFile() && /\.(?:exe|dll)$/i.test(entry.name)) {
        found.push(join(current, entry.name))
      }
    }
  }
  return found
}

/**
 * The DLLs beside `nativeDirectory` the shipped executables need.
 *
 * Walks the PE import closure of every shipped executable, the dynamic modules
 * the host loads by name, and any external roots (the `iam_algorithms` native
 * extension when a workflow uses it, and executables/DLLs a workflow bundles
 * beside its Python program).  An import name that is not present in
 * `nativeDirectory` is supplied by the OS or another runtime (Windows system
 * DLLs, the Python runtime) and is skipped.  When a shipped executable cannot
 * be parsed as PE, the closure cannot be trusted and every DLL is kept.
 * @returns Actual file names in `nativeDirectory` to copy.
 */
export function nativeDllClosure(
  nativeDirectory: string,
  shippedExecutables: readonly string[],
  extraRootDlls: readonly string[] = RUNTIME_DYNAMIC_DLLS,
  externalRoots: readonly string[] = [],
): string[] {
  const files = readdirSync(nativeDirectory, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
  const byLower = new Map(files.map(name => [name.toLowerCase(), name]))
  const allDlls = files.filter(name => name.toLowerCase().endsWith('.dll')).sort()
  const resolveName = (name: string): string | undefined => {
    const lower = name.toLowerCase()
    return byLower.get(lower) ?? (lower.includes('.') ? undefined : byLower.get(`${lower}.dll`))
  }
  const roots = new Map<string, readonly string[]>()
  for (const executable of shippedExecutables) {
    const imported = readPeImportedDlls(join(nativeDirectory, executable))
    if (imported === null) return allDlls
    roots.set(executable, imported)
  }
  const pending: string[] = []
  const seen = new Set<string>()
  const include = (name: string): void => {
    const lower = name.toLowerCase()
    if (!byLower.has(lower) || seen.has(lower)) return
    seen.add(lower)
    pending.push(lower)
  }
  for (const imports of roots.values()) {
    for (const name of imports) {
      const resolved = resolveName(name)
      if (resolved !== undefined) include(resolved)
    }
  }
  for (const root of extraRootDlls) {
    const resolved = resolveName(root)
    if (resolved !== undefined) include(resolved)
  }
  for (const external of externalRoots) {
    if (!existsSync(external)) continue
    const imported = readPeImportedDlls(external)
    // A non-PE extension (an ELF .so on Linux) cannot be narrowed safely.
    if (imported === null) return allDlls
    for (const name of imported) {
      const resolved = resolveName(name)
      if (resolved !== undefined) include(resolved)
    }
  }
  while (pending.length > 0) {
    const lower = pending.shift()
    if (lower === undefined) break
    const actual = byLower.get(lower)
    if (actual === undefined) continue
    const imported = readPeImportedDlls(join(nativeDirectory, actual))
    if (imported === null) continue
    for (const name of imported) {
      const resolved = resolveName(name)
      if (resolved !== undefined) include(resolved)
    }
  }
  return [...seen].map(lower => byLower.get(lower) ?? lower).sort()
}

/**
 * Whether a workflow folder (its entry program or a helper beside it) imports
 * the native algorithm bindings.  Only those DLLs are the heavy part of the
 * native runtime; a workflow that never mentions `iam_algorithms` does not need
 * them shipped.
 */
export function workflowUsesIamAlgorithms(directory: string): boolean {
  const pending = [directory]
  while (pending.length > 0) {
    const current = pending.pop()
    if (current === undefined) break
    const entries = (() => {
      try {
        return readdirSync(current, { withFileTypes: true })
      }
      catch {
        return []
      }
    })()
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name !== '__pycache__' && entry.name !== '.git') pending.push(join(current, entry.name))
      }
      else if (entry.isFile() && /\.pyw?$/i.test(entry.name)) {
        try {
          if (/\biam_algorithms\b/.test(readFileSync(join(current, entry.name), 'utf8'))) return true
        }
        catch (_error) {
          // An unreadable helper is not evidence either way.
        }
      }
    }
  }
  return false
}

/**
 * Copy the resource tree the native chrome reads.  `resource/fonts` is the
 * browser build's ~60 MiB CJK fallback staging set; the desktop readers take
 * CJK glyphs from the system and only need icons and textures.
 */
function copyRuntimeResource(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.toLowerCase() === 'fonts') continue
    cpSync(join(source, entry.name), join(destination, entry.name), { recursive: true })
  }
}

/** Whether a relative path leaves the directory it was taken from. */
function leaves(relativePath: string): boolean {
  return relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)
}

/**
 * An output target may not be, contain, or sit inside a function store
 * the publish reads from.  A target beside the stores is fine; a target at one
 * -- or an ancestor of one -- would let `force` delete the source it is meant
 * to copy.
 */
function refuseFunctionRoots(output: string, roots: readonly string[]): void {
  for (const sourceRoot of roots) {
    const root = existsSync(sourceRoot) ? realpathSync(sourceRoot) : resolve(sourceRoot)
    if (!leaves(relative(root, output)) || !leaves(relative(output, root))) {
      throw new PublishRefusalError(
        `the output cannot replace or contain the function store: ${output}; choose a directory beside it`,
      )
    }
  }
}

/** Move a fully built staging directory into place, keeping the old one on failure. */
function replaceOutput(staging: string, output: string): void {
  let backup: string | undefined
  if (existsSync(output)) {
    backup = `${output}.old-${process.pid}-${Date.now()}`
    renameSync(output, backup)
  }
  try {
    renameSync(staging, output)
  }
  catch (error) {
    if (backup !== undefined) {
      try {
        renameSync(backup, output)
      }
      catch (error) {
        // The original error is the one worth reporting; the backup path is
        // visible beside the target if restoring it also failed.
      }
    }
    throw error
  }
  if (backup !== undefined) {
    try {
      rmSync(backup, { recursive: true, force: true })
    }
    catch (error) {
      // The new app is already in place; an undeletable old copy is litter,
      // not a failed publish.
    }
  }
}

const LOCK_STALE_SECONDS = 60 * 60

/** A blocking sleep without a dependency; `Atomics.wait` is synchronous. */
function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function lockStarted(lock: string): number | undefined {
  let owner: { started?: unknown } | undefined
  try {
    owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')) as { started?: unknown }
  }
  catch (error) {
    // Fall through to the directory's mtime.
  }
  const started = Number(owner?.started)
  if (Number.isFinite(started)) return started
  try {
    return statSync(lock).mtimeMs / 1000
  }
  catch (error) {
    return undefined
  }
}

/**
 * The publisher's half of the same lock the bridge/forge use.
 *
 * A directory created with `mkdirSync` is the atomic operation both languages
 * share.  The owner file is diagnostic; a lock older than an hour is assumed
 * to belong to a process that died, while a live lock is never taken away.
 */
function acquireWorkspaceLock(
  workspace: string,
  purpose: string,
  timeoutMs = 60_000,
): () => void {
  const locks = join(workspace, '.iax', 'locks')
  mkdirSync(locks, { recursive: true })
  const lock = join(locks, 'workspace.lock')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      mkdirSync(lock)
      break
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const started = lockStarted(lock)
      if (started !== undefined && Date.now() / 1000 - started > LOCK_STALE_SECONDS) {
        rmSync(lock, { recursive: true, force: true })
        continue
      }
      if (Date.now() >= deadline) {
        throw new PublishRefusalError(
          `another capability operation is running in this workspace (lock: ${lock}); `
          + 'wait for it or remove the lock if no other session is active',
        )
      }
      sleepSync(100)
    }
  }
  try {
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({
      pid: process.pid, purpose, started: Date.now() / 1000,
    }))
  }
  catch (error) {
    // The directory is the lock; the owner file is diagnostic only.
  }
  return () => {
    try {
      rmSync(lock, { recursive: true, force: true })
    }
    catch (error) {
      // A stale lock is reclaimed by the age check on the next operation.
    }
  }
}

function zipDirectory(directory: string): string {
  const zipPath = `${directory}.zip`
  rmSync(zipPath, { force: true })
  const parent = dirname(directory)
  const name = basename(directory)
  const result = process.platform === 'win32'
    ? spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'),
      ['-a', '-cf', zipPath, '-C', parent, name], { stdio: 'inherit' })
    : spawnSync('zip', ['-r', zipPath, name], { cwd: parent, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`zipping ${directory} failed (${String(result.status)})`)
  return zipPath
}

/**
 * Build the portable folder.
 *
 * The layout is the bridge's own contract rather than a new one: `python/`
 * holds `bridge.py` and `python/vendor`, so `bridge.py`'s `PACKAGE_ROOT` is the
 * app root and its packaged workflow root is `<app>/workflows`.  The host sets
 * `IAM_PYTHON_PACKAGE_DIR` and `IAX_PLATFORM_ROOT` from the same folder.
 */
export function publish(options: PublishOptions): PublishResult {
  const workspace = resolve(options.workspace)
  const release = acquireWorkspaceLock(workspace, 'publish', options.lockTimeoutMs)
  try {
    return publishLocked(options, workspace)
  }
  finally {
    release()
  }
}

function publishLocked(options: PublishOptions, workspace: string): PublishResult {
  const executableName = baseExecutableName(options.base)
  const executablePath = join(options.nativeDirectory, executableName)
  requireFile(executablePath, 'the base executable')
  // Companion viewers travel too: a run whose result is a drawing document
  // opens with the Drawing program, and it must be beside this one.
  const companionNames = companionExecutables(options.base).map(baseExecutableName)
  for (const companion of companionExecutables(options.base)) {
    requireFile(join(options.nativeDirectory, baseExecutableName(companion)), `the ${companion} viewer`)
  }
  requireFile(options.bridgePath, 'bridge.py')
  requireFile(join(options.algorithmsRoot, 'iam_algorithms', '__init__.py'), 'the iam_algorithms package')
  requireFile(join(options.iamRoot, 'iam', '__init__.py'), 'the iam package')

  const layout = pythonLayout(options.pythonDirectory)
  if (layout === undefined) {
    throw new PublishUnavailableError(
      `the Python runtime has no interpreter: ${options.pythonDirectory} `
      + '(expected python.exe, bin/python.exe, bin/python3 or bin/python3.exe)',
    )
  }

  const builtins = resolveBuiltins(options.builtins)
  const selectionWorkspaces = (options.functions ?? []).flatMap(raw =>
    typeof raw === 'object' && typeof raw.workspace === 'string' && raw.workspace !== ''
      ? [resolve(raw.workspace)]
      : [])
  const workspaces = [...new Set([
    workspace,
    ...(options.workspaces ?? []).map(path => resolve(path)),
    ...selectionWorkspaces,
  ])]
  const sources = resolveFunctionSources(options.functions ?? [], {
    publicRoot: resolve(options.publicRoot),
    workspace,
    workspaces,
  })
  const collision = builtins.find(spec => sources.some(source => source.name === spec.id))
  if (collision !== undefined) {
    throw new PublishRefusalError(
      `the built-in app function "${collision.id}" and a published function have the same name; `
      + 'rename one or leave the function out',
    )
  }
  if (sources.length === 0 && builtins.length === 0) {
    throw new PublishRefusalError(
      'nothing was selected: pass at least one function or built-in app function',
    )
  }
  const output = resolve(options.outputDirectory)
  refuseFunctionRoots(output, [
    resolve(options.publicRoot),
    ...workspaces.map(candidate => resolvePrivateFunctionsRoot(candidate)),
  ])
  if (existsSync(output)) {
    if (options.force !== true && readdirSync(output).length > 0) {
      throw new PublishRefusalError(`the output directory is not empty: ${output} (pass force to replace it)`)
    }
  }
  const wantsInstaller = options.installer ?? (process.platform === 'win32')
  if (wantsInstaller && process.platform !== 'win32') {
    throw new PublishUnavailableError('generating an installer is only supported on Windows')
  }
  if (wantsInstaller && options.zip === true) {
    throw new PublishRefusalError(
      'an installer publish outputs only the setup executable; pass installer: false (--no-installer) to write a zip',
    )
  }
  let makensis: string | undefined
  if (wantsInstaller) {
    try {
      makensis = options.makensis ?? findMakeNsis(process.env)
    }
    catch (error) {
      throw new PublishUnavailableError(error instanceof Error ? error.message : String(error))
    }
    if (makensis === undefined) {
      throw new PublishUnavailableError(
        'generating the Windows installer needs the NSIS compiler (makensis.exe); '
        + 'install NSIS, set IAM_MAKENSIS, or give the publisher row config.makensis',
      )
    }
    requireFile(makensis, 'the NSIS compiler')
  }
  const identity = installerIdentity(options.title ?? defaultAppTitle(options.base), output)
  const title = identity.title

  // BUILDING IS NOT PUBLISHING.  The folder is assembled beside its target and
  // renamed into place only after every copy succeeded; a failure half way
  // leaves the previous app exactly as it was.  The staging directory shares
  // the target's parent so the rename stays on one filesystem (and on Windows
  // the old target is moved aside first, because rename does not replace).
  mkdirSync(dirname(output), { recursive: true })
  const staging = mkdtempSync(join(dirname(output), `.${basename(output)}.publish-`))
  let installerTemp: string | undefined
  let installerFinal: string | undefined
  try {
    const build = staging
    cpSync(executablePath, join(build, executableName))
    const shippedExecutables = [executableName]
    for (const name of companionNames) {
      if (shippedExecutables.includes(name)) continue
      cpSync(join(options.nativeDirectory, name), join(build, name))
      shippedExecutables.push(name)
    }
    if (shippedExecutables.includes(baseExecutableName('mining'))) {
      const exporter = toolExecutableName('IaxMiningDataExportTool')
      const exporterPath = join(options.nativeDirectory, exporter)
      if (statSync(exporterPath, { throwIfNoEntry: false })?.isFile()) {
        cpSync(exporterPath, join(build, exporter))
        shippedExecutables.push(exporter)
      }
    }
    // A built-in app function runs a native tool that must travel with it: the
    // base executable already looks beside itself for the importers, and the
    // render function does the same.
    for (const spec of builtins) {
      for (const stem of spec.executables) {
        const executable = toolExecutableName(stem)
        const toolPath = join(options.nativeDirectory, executable)
        requireFile(toolPath, `the ${spec.id} tool (${executable})`)
        cpSync(toolPath, join(build, executable))
        if (!shippedExecutables.includes(executable)) shippedExecutables.push(executable)
      }
    }
    // Ship only the DLL closure the selected executables and dynamic modules
    // need; the development build directory carries many more libraries (PDF,
    // Civil/Architecture, import providers, test helpers) that this app never
    // loads.  iam_algorithms' native extension is heavy, so its closure is
    // included only when a selected workflow actually references it.
    const algorithmsInUse = sources.some(source => workflowUsesIamAlgorithms(source.directory))
    const externalRoots: string[] = []
    if (algorithmsInUse) {
      const packageDirectory = join(options.algorithmsRoot, 'iam_algorithms')
      if (existsSync(packageDirectory)) {
        for (const entry of readdirSync(packageDirectory)) {
          if (/^_native.*\.(?:pyd|so|dylib)$/i.test(entry)) {
            externalRoots.push(join(packageDirectory, entry))
          }
        }
      }
    }
    // A workflow's bundled native tool (e.g. workflows/orebody-report/bin/
    // IaxReportTool.exe) imports platform DLLs the base executables do not.
    const workflowBinaries = sources.flatMap(source => workflowNativeBinaries(source.directory))
    for (const dll of nativeDllClosure(options.nativeDirectory, shippedExecutables,
      RUNTIME_DYNAMIC_DLLS, [...externalRoots, ...workflowBinaries])) {
      cpSync(join(options.nativeDirectory, dll), join(build, dll))
    }
    if (options.fontsDirectory !== undefined && existsSync(options.fontsDirectory)) {
      copyDirectory(options.fontsDirectory, join(build, 'Fonts'))
    }
    if (options.resourceDirectory !== undefined && existsSync(options.resourceDirectory)) {
      copyRuntimeResource(options.resourceDirectory, join(build, 'resource'))
    }

    mkdirSync(join(build, 'workflows'), { recursive: true })
    for (const source of sources) {
      const destination = join(build, 'workflows', source.name)
      copyDirectory(source.directory, destination, skipPythonBytecode)
      // The lock lives outside the workflow directory; carry it so a field
      // reader can see the catalog/algorithm/ABI/schema versions it was packaged
      // with, even though the runtime verifies the manifest and entry hashes.
      const lock = join(workspace, '.iax', 'specs', `${source.name}.lock.json`)
      if (existsSync(lock)) cpSync(lock, join(destination, 'lock.json'))
    }
    const functionSources = builtins.map(spec => materializeAppFunction(spec, build))
    const publishedSources = [...sources, ...functionSources]

    mkdirSync(join(build, 'python', 'vendor'), { recursive: true })
    cpSync(options.bridgePath, join(build, 'python', 'bridge.py'))
    copyDirectory(join(options.algorithmsRoot, 'iam_algorithms'),
      join(build, 'python', 'vendor', 'iam_algorithms'), skipPythonBytecode)
    copyDirectory(join(options.iamRoot, 'iam'), join(build, 'python', 'vendor', 'iam'),
      skipPythonBytecode)
    const sharedIax = [
      join(options.iamRoot, 'iax'),
      resolve(options.iamRoot, '..', '..', '..', 'Host', 'Python', 'iax'),
    ].find(candidate => existsSync(join(candidate, '__init__.py')))
    if (sharedIax !== undefined) {
      copyDirectory(sharedIax, join(build, 'python', 'vendor', 'iax'),
        skipPythonBytecode)
    }
    copyDirectory(options.pythonDirectory, join(build, 'python-runtime'),
      skipPythonRuntimeExtras)
    mkdirSync(join(build, 'workspace'), { recursive: true })

    const python = ['python-runtime', ...layout].join('/')
    const config = buildAppConfig(publishedSources, {
      base: options.base,
      python,
      title,
      ...(options.tabLabel === undefined ? {} : { tabLabel: options.tabLabel }),
      ...(options.groupLabel === undefined ? {} : { groupLabel: options.groupLabel }),
    })
    writeFileSync(join(build, 'iam-app.json'), `${JSON.stringify(config, null, 2)}\n`)

    const receipt = {
      base: options.base,
      executable: executableName,
      createdAt: new Date().toISOString(),
      python,
      workflows: publishedSources.map(source => ({
        name: source.name,
        title: source.title,
        version: source.version,
        manifestSha256: sha256(join(source.directory, 'manifest.json')),
        entrySha256: sha256(join(source.directory, source.entry)),
        ...(source.acceptanceEvidence === undefined
          ? {}
          : { acceptanceEvidence: source.acceptanceEvidence }),
      })),
    }
    writeFileSync(join(build, 'publish.json'), `${JSON.stringify(receipt, null, 2)}\n`)

    if (wantsInstaller && makensis !== undefined) {
      installerFinal = `${output}-setup.exe`
      installerTemp = join(dirname(output), `.${basename(output)}.setup-${process.pid}-${Date.now()}.exe`)
      compileInstaller({
        title: identity.title,
        directoryName: identity.directoryName,
        appId: identity.appId,
        baseExecutable: executableName,
        associations: appInstallerAssociations(identity.appId, shippedExecutables),
        payloadDirectory: staging,
        installerPath: installerTemp,
      }, makensis, process.env)
    }
    if (installerTemp !== undefined && installerFinal !== undefined) {
      // The installer is the only output; the assembled app exists only as
      // staging and is removed once the setup executable is compiled.
      rmSync(output, { recursive: true, force: true })
      rmSync(`${output}.zip`, { force: true })
      rmSync(installerFinal, { force: true })
      renameSync(installerTemp, installerFinal)
      installerTemp = undefined
      rmSync(staging, { recursive: true, force: true })
    }
    else {
      replaceOutput(staging, output)
    }
  }
  catch (error) {
    rmSync(staging, { recursive: true, force: true })
    if (installerTemp !== undefined) rmSync(installerTemp, { force: true })
    throw error
  }

  const installerPath = installerFinal
  const zipPath = installerPath === undefined && options.zip === true ? zipDirectory(output) : undefined
  return {
    ...(installerPath === undefined
      ? { outputDirectory: output, configPath: join(output, 'iam-app.json') }
      : { installerPath }),
    functions: sources,
    ...(builtins.length === 0 ? {} : { builtins: builtins.map(spec => spec.id) }),
    ...(zipPath === undefined ? {} : { zipPath }),
  }
}

/** The platform's native build directory name, the one `build.ps1`/`build.sh` writes. */
function platformDirectory(): string | undefined {
  const names: Record<string, string> = { win32: 'win-native', linux: 'linux-native', darwin: 'macos-native' }
  return names[process.platform]
}

/**
 * A portable Python root, from a directory or an interpreter path.
 *
 * The interpreter may sit at the root or under `bin/`, which is the layout of
 * both the MSYS2 prefix the bindings are built with and the staged runtime the
 * Desktop ships; an interpreter path answers the directory that carries its
 * `lib/`. A bare name such as `python` runs the bridge in-process but is not a
 * runtime a published app can carry, so it answers undefined rather than
 * publishing a folder that cannot start.
 */
function portablePython(...values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (value === undefined || value === '' || !isAbsolute(value)) continue
    for (const root of [value, dirname(value), dirname(dirname(value))]) {
      // A `bin` directory is the interpreter's home, not the runtime root:
      // copying it alone would leave the stdlib behind.
      if (basename(root).toLowerCase() === 'bin') continue
      if (pythonLayout(root) !== undefined) return root
    }
  }
  return undefined
}

/**
 * Where publishing copies from on this deployment.
 *
 * The packaged Desktop names everything through environment variables; a
 * checkout falls back to the sibling IAX build.  A row's `config:` wins over
 * both, so a deployment can point at another tree without editing this file.
 */
export function resolvePublishSources(
  environment: NodeJS.ProcessEnv = process.env,
  config: PublishConfig = {},
  home?: string,
): PublishSources {
  const platform = platformDirectory()
  if (platform === undefined) {
    throw new PublishUnavailableError(`publishing a native app is not supported on ${process.platform}`)
  }
  const iax = environment.IAX_ROOT ?? environment.IAX_PLATFORM_ROOT
    ?? resolve(packageRoot, '..', '..', '..', '..', 'IAX')
  const bridgePath = config.bridge ?? environment.IAM_BRIDGE_SCRIPT
    ?? join(packageRoot, '..', 'iam', 'algorithm-bridge', 'python', 'bridge.py')
  const vendor = join(dirname(bridgePath), 'vendor')
  const nativeDirectory = config.nativeDir ?? environment.IAM_NATIVE_DIR
    ?? join(iax, 'build', 'exe', platform)
  const pythonDirectory = portablePython(
    config.python,
    environment.IAX_APP_PYTHON_DIR,
    environment.IAM_BRIDGE_PYTHON,
  )
  if (pythonDirectory === undefined) {
    throw new PublishUnavailableError(
      'publishing bundles a portable Python runtime, and none is configured; '
      + 'set IAX_APP_PYTHON_DIR or IAM_BRIDGE_PYTHON to a runtime directory (or an interpreter inside one), '
      + 'or give the publisher row config.python',
    )
  }
  const makensis = findMakeNsis(environment, config.makensis)
  return {
    nativeDirectory,
    pythonDirectory,
    bridgePath,
    algorithmsRoot: config.algorithms ?? environment.IAM_PYTHON_PACKAGE_DIR
      ?? (existsSync(join(vendor, 'iam_algorithms')) ? vendor : join(iax, 'build', 'CMakePlatforms', platform, 'IAX', 'IAM', 'Host', 'Python')),
    iamRoot: config.iam ?? environment.IAM_MINING_PYTHON_DIR
      ?? (existsSync(join(vendor, 'iam')) ? vendor : join(iax, 'IAX', 'IAM', 'Host', 'Python')),
    fontsDirectory: config.fonts ?? environment.IAM_FONTS_DIR ?? environment.ACAD ?? join(iax, 'Fonts'),
    resourceDirectory: config.resource ?? environment.IAX_RESOURCE
      ?? (existsSync(join(nativeDirectory, 'resource')) ? join(nativeDirectory, 'resource') : join(iax, 'resource')),
    publicRoot: resolvePublicFunctionsRoot(config, home, environment),
    ...(makensis === undefined ? {} : { makensis }),
  }
}

/** Names the tool may not replace or delete, even with force. */
const PROTECTED_OUTPUTS = new Set(['.iax', '.agents'])

/**
 * Resolve a publish target inside a workspace.
 *
 * The tool writes hundreds of megabytes and can replace a directory, so the
 * target is confined to the session workspace the same way the forge confines
 * a validate path, and the directories that hold the user's own data are never
 * themselves replaceable.  The nearest existing ancestor is resolved through
 * symlinks, so a link cannot walk the target out.
 */
export function resolveWorkspaceOutput(workspace: string, target: string): string {
  const root = realpathSync(workspace)
  let resolved = resolve(root, target)
  const missing: string[] = []
  while (!existsSync(resolved)) {
    missing.unshift(basename(resolved))
    const parent = dirname(resolved)
    if (parent === resolved) break
    resolved = parent
  }
  const real = resolve(realpathSync(resolved), ...missing)
  const inside = relative(root, real)
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new PublishRefusalError(`the output escapes the workspace: ${real} is outside ${root}`)
  }
  if (inside === '') throw new PublishRefusalError('the output cannot be the workspace itself')
  const first = inside.split(sep)[0] ?? ''
  if (first === '.git' || PROTECTED_OUTPUTS.has(first)) {
    throw new PublishRefusalError(`the output cannot replace ${inside}; choose a directory beside it`)
  }
  return real
}
