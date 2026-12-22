/**
 * Functions published to the Harness: the publishing gate, the public
 * and per-workspace stores, deterministic icon generation, offline analysis
 * and invocation.
 *
 * A published function is a copy of one active `.iax/workflows/<name>` capability
 * package plus `function.json` metadata and an `icon.svg`. Public functions live under
 * the Harness home; private ones live under `<workspace>/.iax/functions`.
 * The store and the AlgorithmBridge launcher need no model or network.
 */
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { callWorkflowRun, FrozenFunctionUnavailableError, type WorkflowRunConfig } from './bridge.js'

export { FrozenFunctionUnavailableError }

/** The function metadata schema this store writes and reads. */
export const FUNCTION_SCHEMA = 'iax.frozen-function/1'

/** The input kinds the browser dialog and the manifest gate accept. */
export const SUPPORTED_INPUT_KINDS = new Set([
  'path', 'resource-id', 'enum', 'number', 'list', 'material-label', 'boolean', 'text',
])

/**
 * Map a free-text kind from an older capability package to a kind the dialogs
 * draw. Unknown descriptions fall back to text, matching the native host.
 */
export function canonicalInputKind(kind: string): string {
  const normalized = kind.trim().toLowerCase()
  if (SUPPORTED_INPUT_KINDS.has(normalized)) return normalized
  if (/^path\b/.test(normalized)) return 'path'
  if (/^(?:positive\s+|non-?negative\s+|negative\s+)?(?:number|integer|int|float|decimal)\b/.test(normalized)) return 'number'
  if (/^(?:bool|boolean)\b/.test(normalized)) return 'boolean'
  if (/^enum\b/.test(normalized)) return 'enum'
  if (/^list\b/.test(normalized) && !/[{\[]/.test(normalized) && !/\b(?:object|dict|record|struct)\b/.test(normalized)) {
    return 'list'
  }
  return 'text'
}

/** Rewrite free-text input kinds in the manifest copy a publication stores. */
function canonicalManifest(manifest: Record<string, unknown>): Record<string, unknown> {
  const inputs = manifest.inputs
  if (!isObject(inputs)) return manifest
  const map = (list: unknown): unknown => Array.isArray(list)
    ? list.map(entry => isObject(entry) && typeof entry.kind === 'string' && entry.kind.trim() !== ''
      ? { ...entry, kind: canonicalInputKind(entry.kind) }
      : entry)
    : list
  return {
    ...manifest,
    inputs: {
      ...inputs,
      ...(Object.hasOwn(inputs, 'required') ? { required: map(inputs.required) } : {}),
      ...(Object.hasOwn(inputs, 'optional') ? { optional: map(inputs.optional) } : {}),
    },
  }
}

export interface FrozenFunctionConfig extends WorkflowRunConfig {
  /** Offer model-assisted parameter completion and workflow features in the function dialog. */
  allowModelAssistance?: boolean
  /** Where public functions live; else `$IAX_FUNCTIONS_DIR`, else `<home>/iax/functions`. */
  publicRoot?: string
  /** Last-resort workspace when the session probe and a call argument name none. */
  workspace?: string
  /** How long publishing waits for another freeze/publish lock (default 60 seconds). */
  lockTimeoutMs?: number
}

export interface FrozenFunctionMetadata {
  readonly schema: string
  readonly name: string
  readonly title: string
  readonly answers: string
  readonly scope: 'private' | 'public'
  readonly workspace?: string
  readonly version: string | null
  readonly entry: string
  readonly publishedAt: string
  readonly icon: string
  readonly frozenParameters: Record<string, unknown>
  readonly offline: OfflineSummary
}

export interface OfflineSummary {
  readonly aiFree: boolean
  readonly offlineCapable: boolean
  readonly defectsWithoutLlm: readonly string[]
  readonly manualInputs: readonly string[]
}

export interface InputDeclaration {
  readonly name: string
  readonly kind: string
  readonly means: string
  readonly required: boolean
  readonly choices?: readonly string[]
  readonly refused_when?: string
  readonly why_not_inferred?: string
  readonly note?: string
  readonly default?: unknown
  readonly suggested?: unknown
}

export interface DeclarationList {
  readonly required: readonly InputDeclaration[]
  readonly optional: readonly InputDeclaration[]
}

export interface ReferenceMatch {
  readonly source: string
  readonly line: number
  readonly label: string
  readonly excerpt: string
}

export interface OfflineAnalysis extends OfflineSummary {
  readonly aiReferences: readonly ReferenceMatch[]
  readonly networkReferences: readonly ReferenceMatch[]
}

export interface PublishFunctionOptions {
  readonly workspace: string
  readonly name: string
  readonly scope: 'private' | 'public'
  readonly title?: string
  readonly frozenParameters?: Record<string, unknown>
  readonly replace?: boolean
  readonly preview?: boolean
  readonly signal?: AbortSignal
  readonly config?: FrozenFunctionConfig
  readonly home?: string | undefined
  readonly now?: string
}

export interface ListFunctionsOptions {
  readonly workspace?: string
  readonly config?: FrozenFunctionConfig
  readonly home?: string | undefined
}

export interface InvokeFunctionOptions {
  readonly workspace?: string
  readonly id?: string
  readonly name?: string
  readonly scope?: 'private' | 'public'
  readonly arguments?: Record<string, unknown>
  readonly config?: FrozenFunctionConfig
  readonly home?: string | undefined
  readonly signal?: AbortSignal
}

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

/** A workflow/directory name is one path component, never a traversal or an id separator. */
export function isValidFunctionName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && value === value.trim() && value !== '.' && value !== '..' && !value.startsWith('.')
    && !/[:/\\\0\r\n\t]/.test(value)
}

/** Whether a relative path leaves the directory it was taken from. */
function leaves(relativePath: string): boolean {
  return relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)
}

/** The platform program hash: UTF-8 text with newlines normalized (matches the forge/bridge). */
function workflowSourceSha256(path: string): string {
  const text = readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** The store where public functions live. */
export function resolvePublicRoot(config: FrozenFunctionConfig = {}, home?: string): string {
  const configured = config.publicRoot || process.env.IAX_FUNCTIONS_DIR
  if (configured) return resolve(configured)
  const base = home || process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(base, 'iax', 'functions')
}

/** The store where one workspace's private functions live. */
export function resolvePrivateRoot(workspace: string): string {
  return join(workspace, '.iax', 'functions')
}

function normalizeDeclaration(entry: unknown, required: boolean): InputDeclaration | null {
  if (!isObject(entry) || typeof entry.name !== 'string' || entry.name.trim() === '') return null
  const declaration: {
    name: string
    kind: string
    means: string
    required: boolean
    choices?: readonly string[]
    refused_when?: string
    why_not_inferred?: string
    note?: string
    default?: unknown
    suggested?: unknown
  } = {
    name: entry.name,
    kind: typeof entry.kind === 'string' && entry.kind.trim().length > 0 ? canonicalInputKind(entry.kind) : 'text',
    means: typeof entry.means === 'string' ? entry.means : '',
    required,
  }
  if (Array.isArray(entry.choices) && entry.choices.every(choice => typeof choice === 'string')) {
    declaration.choices = [...entry.choices]
  }
  for (const key of ['refused_when', 'why_not_inferred', 'note'] as const) {
    if (typeof entry[key] === 'string') declaration[key] = entry[key]
  }
  if ('default' in entry) declaration.default = entry.default
  if ('suggested' in entry) declaration.suggested = entry.suggested
  return declaration
}

/** Read and normalize the capability package's input declarations. */
export function declarationsOf(manifest: unknown): DeclarationList {
  const inputs = isObject(manifest) ? manifest.inputs : undefined
  const read = (value: unknown, required: boolean): InputDeclaration[] => {
    if (!Array.isArray(value)) return []
    const list: InputDeclaration[] = []
    for (const entry of value) {
      const declaration = normalizeDeclaration(entry, required)
      if (declaration !== null) list.push(declaration)
    }
    return list
  }
  const inputObject = isObject(inputs) ? inputs : {}
  return { required: read(inputObject.required, true), optional: read(inputObject.optional, false) }
}

/** The publish gate checks the dialog contract and the source hash the freeze recorded. */
export function validatePublishManifest(manifest: Record<string, unknown>, entryPath: string, directory: string): string[] {
  const problems: string[] = []
  requireText(problems, 'title', manifest.title)
  requireText(problems, 'answers', manifest.answers)
  if (manifest.inputs !== undefined && !isObject(manifest.inputs)) {
    problems.push('inputs must be an object')
  } else if (manifest.inputs !== undefined) {
    const inputs = manifest.inputs as Record<string, unknown>
    const names = new Set<string>()
    for (const kind of ['required', 'optional'] as const) {
      const list = inputs[kind]
      if (list === undefined) continue
      if (!Array.isArray(list)) { problems.push(`inputs.${kind} must be an array`); continue }
      list.forEach((entry: unknown, index: number) => {
        const at = `inputs.${kind}[${index}]`
        if (!isObject(entry)) { problems.push(`${at} must be an object`); return }
        if (typeof entry.name !== 'string' || entry.name.trim().length === 0) problems.push(`${at}.name is empty`)
        else if (names.has(entry.name)) problems.push(`${at}.name "${entry.name}" is repeated`)
        else names.add(entry.name)
        if (typeof entry.kind !== 'string' || entry.kind.trim().length === 0) {
          problems.push(`${at}.kind is empty`)
        }
        requireText(problems, `${at}.means`, entry.means)
        if (kind === 'required') requireText(problems, `${at}.refused_when`, entry.refused_when)
        if (entry.why_not_inferred !== undefined) requireText(problems, `${at}.why_not_inferred`, entry.why_not_inferred)
        if (typeof entry.kind === 'string' && canonicalInputKind(entry.kind) === 'enum') {
          if (!Array.isArray(entry.choices) || entry.choices.length === 0) {
            problems.push(`${at}.choices is empty for an enum`)
          }
        }
        if (entry.choices !== undefined) {
          if (!Array.isArray(entry.choices) || entry.choices.length === 0
              || !entry.choices.every(choice => typeof choice === 'string' && choice.length > 0)) {
            problems.push(`${at}.choices must be non-empty strings`)
          }
        }
        const probe = normalizeDeclaration(entry, kind === 'required')
        if (probe !== null && entry.default !== undefined) {
          for (const message of valueProblems(probe, entry.default)) problems.push(`${at}.default: ${message}`)
        }
      })
    }
  }
  const entry = typeof manifest.entry === 'string' && manifest.entry.length > 0 ? manifest.entry : 'workflow.py'
  const resolved = resolve(directory, entry)
  if (!/^[\p{L}\p{N}_.-]+\.py$/u.test(entry) || resolved !== entryPath) {
    problems.push(`entry ${entry} must name one Python file in the capability package directory`)
  } else if (!existsSync(resolved)) {
    problems.push(`entry ${entry} is missing`)
  } else if (typeof manifest.source_sha256 === 'string' && manifest.source_sha256.length > 0
      && workflowSourceSha256(resolved) !== manifest.source_sha256) {
    problems.push('the program changed after it was packaged; package the capability again before publishing')
  }
  return problems
}

/** Why one value does not satisfy an input declaration. */
function valueProblems(declaration: InputDeclaration, value: unknown): string[] {
  if (value === undefined) return []
  switch (declaration.kind) {
    case 'enum':
      if (typeof value !== 'string' || !(declaration.choices ?? []).includes(value)) {
        return [`"${String(value)}" is not one of the choices for ${declaration.name}: ${(declaration.choices ?? []).join(', ')}`]
      }
      return []
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? [] : [`${declaration.name} must be a finite number`]
    case 'boolean':
      return typeof value === 'boolean' ? [] : [`${declaration.name} must be true or false`]
    case 'list': {
      if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
        return [`${declaration.name} must be a list of strings`]
      }
      if (declaration.required && value.length === 0) {
        return [`${declaration.name} must not be empty`]
      }
      if (declaration.choices !== undefined) {
        const unknown = value.filter(item => !(declaration.choices ?? []).includes(item))
        if (unknown.length > 0) return [`${declaration.name} contains values not in its choices: ${unknown.join(', ')}`]
      }
      return []
    }
    default:
      return typeof value === 'string' && value.trim().length > 0
        ? []
        : [`${declaration.name} must be a non-empty string`]
  }
}

/** Remove undefined fields while copying a plain record. */
function definedEntries(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))
}

/** Deterministic fixed parameters: manifest defaults, single-choice enums, then the publisher's overrides. */
export function computeFrozenParameters(
  declarations: DeclarationList,
  overrides: Record<string, unknown>,
): { frozenParameters: Record<string, unknown>; problems: string[] } {
  const problems: string[] = []
  const frozen = new Map<string, unknown>()
  const all = [...declarations.required, ...declarations.optional]
  const byName = new Map(all.map(declaration => [declaration.name, declaration]))
  for (const declaration of all) {
    if (declaration.default !== undefined) {
      const issues = valueProblems(declaration, declaration.default)
      if (issues.length > 0) problems.push(`default for ${declaration.name}: ${issues.join('; ')}`)
      else frozen.set(declaration.name, declaration.default)
    } else if (declaration.kind === 'enum' && declaration.choices?.length === 1) {
      frozen.set(declaration.name, declaration.choices[0])
    }
  }
  for (const [name, value] of Object.entries(overrides)) {
    const declaration = byName.get(name)
    if (declaration === undefined) {
      problems.push(`fixed parameter "${name}" is not a declared input`)
      continue
    }
    const issues = valueProblems(declaration, value)
    if (issues.length > 0) problems.push(`fixed parameter ${name}: ${issues.join('; ')}`)
    else frozen.set(name, value)
  }
  return { frozenParameters: Object.fromEntries(frozen), problems }
}

interface LinePattern {
  readonly label: string
  readonly test: (line: string) => boolean
}

const WORKSPACE_PATTERNS: readonly LinePattern[] = [
  { label: 'an absolute Windows path', test: line => /[A-Za-z]:[\\/]/.test(line) },
  { label: 'a UNC path', test: line => /\\\\[A-Za-z0-9._-]+\\/.test(line) },
  {
    label: 'an absolute POSIX path',
    test: line => /(^|[\s"'=:(,])\/(?:home|Users|root|tmp|var|opt|mnt|media|Volumes|private|workspace)\//.test(line),
  },
  { label: 'a .iax/.agents/.dsh workspace path', test: line => /(^|[^A-Za-z0-9_])(\.iax|\.agents|\.dsh)[\\/]/.test(line) },
  { label: 'the current working directory', test: line => /\b(?:os\.getcwd|Path\.cwd|Path\(\)\.cwd|process\.cwd|getcwd)\s*\(/.test(line) },
  { label: 'the IAX_EXECUTION_WORKSPACE binding', test: line => /\bIAX_EXECUTION_WORKSPACE\b/.test(line) },
]

const AI_PATTERNS: readonly LinePattern[] = [
  {
    label: 'an LLM client or model call',
    test: line => new RegExp(
      '\\b(?:openai|anthropic|dsh-llm|llm|llm\\.stream|'
      + 'generate_text|chat_completion|ctx\\.llm)\\b', 'i',
    ).test(line),
  },
  {
    label: 'a skill or agent capability',
    test: line => new RegExp(
      '\\b(?:SKILL\\.md|tool_skill|tool-skill|skill-filesystem|'
      + 'invoke_skill|execute_skill|use_skill|ask_user_question)\\b', 'i',
    ).test(line),
  },
]

const NETWORK_PATTERNS: readonly LinePattern[] = [
  {
    label: 'a network client',
    test: line => new RegExp(
      '\\b(?:import\\s+requests|from\\s+requests\\b|requests\\.(?:get|post|put|delete)\\s*\\(|'
      + 'urllib\\.request|urllib\\.request\\.urlopen|http\\.client|aiohttp|httpx|'
      + 'socket\\.socket|import\\s+socket|from\\s+socket)\\b',
    ).test(line),
  },
]

function scanLines(text: string, source: string, patterns: readonly LinePattern[]): ReferenceMatch[] {
  const matches: ReferenceMatch[] = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? ''
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    if (source.endsWith('.py') && trimmed.startsWith('#')) continue
    for (const pattern of patterns) {
      if (!pattern.test(raw)) continue
      matches.push({
        source,
        line: index + 1,
        label: pattern.label,
        excerpt: raw.trim().slice(0, 160),
      })
      break
    }
  }
  return matches
}

/** Why a function cannot be published as public: it reads its own workspace. */
export function findWorkspaceDependencies(
  manifest: Record<string, unknown>,
  manifestText: string,
  sourceText: string,
  entryName: string,
): { reasons: string[]; evidence: ReferenceMatch[] } {
  const evidence: ReferenceMatch[] = []
  for (const key of ['workspace', 'workspace_bound', 'requires_workspace'] as const) {
    if (manifest[key] !== undefined && manifest[key] !== false) {
      evidence.push({
        source: 'manifest.json', line: 1, label: `manifest declares "${key}"`,
        excerpt: `${key}: ${JSON.stringify(manifest[key])}`.slice(0, 160),
      })
    }
  }
  if (isObject(manifest.specs)) {
    for (const [kind, declaration] of Object.entries(manifest.specs)) {
      if (!isObject(declaration) || typeof declaration.default !== 'string') continue
      if (declaration.default.includes('.iax') || declaration.default.includes('.agents')) {
        evidence.push({
          source: 'manifest.json', line: 1, label: `specs.${kind}.default points at a workspace directory`,
          excerpt: declaration.default.slice(0, 160),
        })
      }
    }
  }
  evidence.push(...scanLines(manifestText, 'manifest.json', WORKSPACE_PATTERNS))
  evidence.push(...scanLines(sourceText, entryName, WORKSPACE_PATTERNS))
  const unique: ReferenceMatch[] = []
  const seen = new Set<string>()
  for (const item of evidence) {
    const key = `${item.source}:${item.line}:${item.label}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(item)
  }
  const reasons = unique.map(item => `${item.source}:${item.line} uses ${item.label}`)
  return { reasons, evidence: unique.slice(0, 40) }
}

/** Scan for model and network dependencies and state what breaks without a model. */
export function analyzeOffline(
  manifest: Record<string, unknown>,
  manifestText: string,
  sourceText: string,
  entryName: string,
  declarations: DeclarationList,
  frozenParameters: Record<string, unknown>,
  supportingSources: ReadonlyMap<string, string> = new Map(),
): OfflineAnalysis {
  const aiReferences: ReferenceMatch[] = []
  const networkReferences: ReferenceMatch[] = []
  const defects: string[] = []
  for (const key of ['ai_dependencies', 'network_dependencies'] as const) {
    const declared = manifest[key]
    if (!Array.isArray(declared)) continue
    for (const item of declared) {
      if (typeof item !== 'string' || item.trim() === '') continue
      const message = `manifest declares ${key}: ${item}`
      if (key === 'ai_dependencies') {
        defects.push(`${message} — this function needs a large model and cannot run without one`)
      } else {
        defects.push(`${message} — this function requires network access and cannot run offline`)
      }
    }
  }
  const manifestAi = scanLines(manifestText, 'manifest.json', AI_PATTERNS)
  const sourceAi = scanLines(sourceText, entryName, AI_PATTERNS)
  aiReferences.push(...manifestAi, ...sourceAi)
  const manifestNetwork = scanLines(manifestText, 'manifest.json', NETWORK_PATTERNS)
  const sourceNetwork = scanLines(sourceText, entryName, NETWORK_PATTERNS)
  networkReferences.push(...manifestNetwork, ...sourceNetwork)
  for (const [name, text] of supportingSources) {
    aiReferences.push(...scanLines(text, name, AI_PATTERNS))
    networkReferences.push(...scanLines(text, name, NETWORK_PATTERNS))
  }
  for (const item of aiReferences) {
    defects.push(`${item.source}:${item.line} references ${item.label}; this step may be unavailable without a model`)
  }
  for (const item of networkReferences) {
    defects.push(`${item.source}:${item.line} references ${item.label}; this step may fail without network access`)
  }
  const explicitAi = Array.isArray(manifest.ai_dependencies) && manifest.ai_dependencies.length > 0
  const explicitNetwork = Array.isArray(manifest.network_dependencies) && manifest.network_dependencies.length > 0
  const aiFree = aiReferences.length === 0 && !explicitAi
  const offlineCapable = aiFree && networkReferences.length === 0 && !explicitNetwork
  const manualInputs = declarations.required
    .map(declaration => declaration.name)
    .filter(name => !Object.hasOwn(frozenParameters, name))
  return {
    aiFree,
    offlineCapable,
    defectsWithoutLlm: [...new Set(defects)],
    manualInputs,
    aiReferences,
    networkReferences,
  }
}

function escapeXml(value: string): string {
  return value.replace(/[<>&"']/g, character => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
  })[character] ?? character)
}

type IconKind =
  | 'flow' | 'import' | 'export' | 'render' | 'report'
  | 'compute' | 'cube' | 'layers' | 'section' | 'search' | 'check'

/** Same keyword order as the app publisher and the native ribbon classifier. */
function semanticIconKind(name: string, title: string, answers = ''): IconKind {
  const text = `${name} ${title} ${answers}`.toLowerCase()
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

const ICON_STYLES: Record<IconKind, { base: string; accent: string; glyph: string }> = {
  import: {
    base: '#0e9f6e', accent: '#0b7a54',
    glyph: '<path d="M18 38v8h28v-8"/><path d="M32 14v20"/><path d="M24 27l8 8 8-8"/>',
  },
  export: {
    base: '#d97706', accent: '#b45309',
    glyph: '<path d="M18 38v8h28v-8"/><path d="M32 38V16"/><path d="M24 24l8-8 8 8"/>',
  },
  render: {
    base: '#7c3aed', accent: '#5b21b6',
    glyph: '<rect x="15" y="17" width="34" height="30" rx="5"/><path d="M19 42l9-11 6 7 5-7 6 11"/>'
      + '<circle cx="23" cy="25" r="2.5" fill="#fff" stroke="none"/>',
  },
  report: {
    base: '#2563eb', accent: '#1e40af',
    glyph: '<path d="M22 14h15l9 9v27H22z"/><path d="M37 14v9h9"/>'
      + '<path d="M27 32h14M27 39h14M27 46h9"/>',
  },
  compute: {
    base: '#db2777', accent: '#9d174d',
    glyph: '<circle cx="32" cy="32" r="8"/><circle cx="32" cy="32" r="2.5" fill="#fff" stroke="none"/>'
      + '<path d="M32 16v5M32 43v5M16 32h5M43 32h5M22 22l4 4M38 38l4 4M42 22l-4 4M26 38l-4 4"/>',
  },
  cube: {
    base: '#0284c7', accent: '#075985',
    glyph: '<path d="M32 15l15 9v16l-15 9-15-9V24z"/>'
      + '<path d="M32 32L17 24M32 32l15-8M32 32v17"/>',
  },
  layers: {
    base: '#0d9488', accent: '#115e59',
    glyph: '<path d="M32 14l15 8-15 8-15-8z"/><path d="M17 31l15 8 15-8"/><path d="M17 39l15 8 15-8"/>',
  },
  section: {
    base: '#ea580c', accent: '#c2410c',
    glyph: '<rect x="17" y="17" width="30" height="30" rx="5" /><path d="M19 36l6-9 7 11 6-10 6 8"/>',
  },
  search: {
    base: '#475569', accent: '#334155',
    glyph: '<circle cx="28" cy="28" r="11"/><path d="M36 36l11 11"/>',
  },
  check: {
    base: '#16a34a', accent: '#15803d',
    glyph: '<circle cx="32" cy="32" r="16"/><path d="M23 33l6 6 12-14"/>',
  },
  flow: {
    base: '', accent: '',
    glyph: '<path d="M19 32l20-10M19 32l20 10"/>'
      + '<circle cx="18" cy="32" r="4" fill="#fff" stroke="none"/>'
      + '<circle cx="46" cy="21" r="4" fill="#fff" stroke="none"/>'
      + '<circle cx="46" cy="43" r="4" fill="#fff" stroke="none"/>',
  },
}

/** Build a deterministic 64px SVG icon from the function name and title. */
export function generateIcon(title: string, name: string, answers = ''): string {
  const digest = createHash('sha256').update(`${name}\n${title}`).digest()
  const hue = Math.floor(((digest[0] ?? 0) * 360) / 256)
  const hue2 = (hue + 34) % 360
  const kind = semanticIconKind(name, title, answers)
  const style = ICON_STYLES[kind]
  const base = style.base === '' ? `hsl(${hue} 62% 46%)` : style.base
  const accent = style.accent === '' ? `hsl(${hue2} 68% 38%)` : style.accent
  const label = title || name
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64" role="img" aria-label="${escapeXml(label)}">
  <title>${escapeXml(label === name ? label : `${label} (${name})`)}</title>
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${base}"/><stop offset="1" stop-color="${accent}"/></linearGradient></defs>
  <rect x="2" y="2" width="60" height="60" rx="16" fill="url(#g)"/>
  <rect x="8" y="7" width="48" height="24" rx="10" fill="#fff" opacity=".12"/>
  <g fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">${style.glyph}</g>
</svg>
`
}

/** Move a staged directory into place, restoring the old copy if the swap fails. */
function replaceDirectory(staging: string, target: string): void {
  let backup: string | undefined
  if (existsSync(target)) {
    backup = `${target}.old-${process.pid}-${Date.now()}`
    renameSync(target, backup)
  }
  try {
    renameSync(staging, target)
  } catch (error) {
    if (backup !== undefined) {
      try { renameSync(backup, target) } catch (_restoreError) { /* keep the original error */ }
    }
    throw error
  }
  if (backup !== undefined) {
    try { rmSync(backup, { recursive: true, force: true }) } catch (_cleanupError) { /* old copy is litter */ }
  }
}

function metadataOf(directory: string): {
  metadata: FrozenFunctionMetadata
  manifest: Record<string, unknown>
  manifestText: string
} | null {
  try {
    const metadataText = readFileSync(join(directory, 'function.json'), 'utf8')
    const manifestText = readFileSync(join(directory, 'manifest.json'), 'utf8')
    const metadata = JSON.parse(metadataText) as FrozenFunctionMetadata
    const manifest = JSON.parse(manifestText) as Record<string, unknown>
    if (!isObject(metadata) || metadata.schema !== FUNCTION_SCHEMA || !isObject(manifest)
        || typeof metadata.title !== 'string' || typeof metadata.answers !== 'string'
        || !isObject(metadata.frozenParameters) || !isObject(metadata.offline)
        || typeof metadata.offline.aiFree !== 'boolean' || typeof metadata.offline.offlineCapable !== 'boolean'
        || !Array.isArray(metadata.offline.defectsWithoutLlm) || !metadata.offline.defectsWithoutLlm.every(item => typeof item === 'string')
        || !Array.isArray(metadata.offline.manualInputs) || !metadata.offline.manualInputs.every(item => typeof item === 'string')) return null
    return { metadata, manifest, manifestText }
  } catch (_unreadable) {
    return null
  }
}

const LOCK_STALE_SECONDS = 60 * 60

function lockStarted(lock: string): number | undefined {
  let owner: { started?: unknown } | undefined
  try {
    owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')) as { started?: unknown }
  } catch (_diagnosticOnly) {
    // Fall through to the directory's mtime.
  }
  const started = Number(owner?.started)
  if (Number.isFinite(started)) return started
  try {
    return statSync(lock).mtimeMs / 1000
  } catch (_missingLock) {
    return undefined
  }
}

/** Directory lock interoperable with capability forge's workspace lock. */
async function acquireLock(lock: string, timeoutMs = 60_000, signal?: AbortSignal): Promise<() => void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    signal?.throwIfAborted()
    try {
      mkdirSync(lock)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const started = lockStarted(lock)
      if (started !== undefined && Date.now() / 1000 - started > LOCK_STALE_SECONDS) {
        rmSync(lock, { recursive: true, force: true })
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `another capability operation is running (lock: ${lock}); `
          + 'wait for it or remove the lock if no other session is active',
        )
      }
      await delay(100, undefined, { signal })
    }
  }
  try {
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({
      pid: process.pid, purpose: 'function-publish', started: Date.now() / 1000,
    }))
  } catch (_diagnosticOnly) {
    // The directory is the lock; the owner file is diagnostic only.
  }
  return () => {
    try {
      rmSync(lock, { recursive: true, force: true })
    } catch (_staleLock) {
      // A stale lock is reclaimed by the age check on the next operation.
    }
  }
}

/**
 * Publish one active capability package as a private or public Harness function.
 * @param options - the source workspace, function name, scope and fixed parameters.
 * @returns a value: `{ ok: true, ... }`, a refusal with findings, or a public-eligibility refusal with reasons.
 */
export async function publishFunction(options: PublishFunctionOptions): Promise<Record<string, unknown>> {
  const config = options.config ?? {}
  const name = options.name
  if (!isValidFunctionName(name)) {
    return { ok: false, refused: `"${String(name)}" is not a function name; names are single path components` }
  }
  if (options.scope !== 'private' && options.scope !== 'public') {
    return { ok: false, refused: '"scope" must be private or public' }
  }
  let release: () => void
  let workspace: string
  try {
    workspace = realpathSync(options.workspace)
    const locks = join(workspace, '.iax', 'locks')
    mkdirSync(locks, { recursive: true })
    release = await acquireLock(join(locks, 'workspace.lock'), config.lockTimeoutMs, options.signal)
  } catch (error) {
    return { ok: false, refused: error instanceof Error ? error.message : String(error) }
  }
  try {
    return await publishFunctionLocked(options, workspace, config)
  } finally {
    release()
  }
}

const PACKAGE_SOURCE_EXTENSIONS = new Set(['.py', '.json', '.yml', '.yaml', '.toml', '.sh', '.ps1', '.bat', '.cmd', '.js', '.mjs', '.ts'])
const PUBLICATION_RESERVED = new Set(['function.json', 'icon.svg', 'versions'])

function packageSources(directory: string, root = directory): Map<string, string> {
  if (!lstatSync(directory).isDirectory()) throw new Error(`Workflow directory must be a real directory: ${directory}`)
  const sources = new Map<string, string>()
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === '__pycache__' || (directory === root && PUBLICATION_RESERVED.has(entry.name))) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      for (const [name, source] of packageSources(path, root)) sources.set(name, source)
    } else if (!entry.isFile()) {
      throw new Error(`A published function requires regular files and directories: ${relative(root, path)}`)
    } else if (PACKAGE_SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      sources.set(relative(root, path), readFileSync(path, 'utf8'))
    }
  }
  return sources
}

async function publishFunctionLocked(
  options: PublishFunctionOptions,
  workspace: string,
  config: FrozenFunctionConfig,
): Promise<Record<string, unknown>> {
  const name = options.name
  const sourceDirectory = join(workspace, '.iax', 'workflows', name)
  const manifestPath = join(sourceDirectory, 'manifest.json')
  if (!existsSync(manifestPath)) {
    return { ok: false, refused: `no capability package named "${name}" under ${join(workspace, '.iax', 'workflows')}` }
  }
  let manifestText: string
  let manifest: Record<string, unknown>
  let sources: Map<string, string>
  try {
    if (realpathSync(sourceDirectory) !== sourceDirectory) throw new Error('The capability package must be in its workspace workflow store')
    sources = packageSources(sourceDirectory)
    manifestText = sources.get('manifest.json') ?? ''
    const parsed: unknown = JSON.parse(manifestText)
    if (!isObject(parsed)) return { ok: false, refused: `capability package ${name}: manifest.json must be a JSON object` }
    manifest = parsed
  } catch (error) {
    return { ok: false, refused: `capability package ${name} could not be read (${String(error)})` }
  }
  if (manifest.status === 'draft') {
    return { ok: false, refused: `capability package ${name} is a draft; package it before publishing` }
  }
  if (manifest.name !== undefined && manifest.name !== name) {
    return { ok: false, refused: `capability package ${name}: the manifest name must match the directory` }
  }
  const entry = typeof manifest.entry === 'string' && manifest.entry.length > 0 ? manifest.entry : 'workflow.py'
  const entryPath = resolve(sourceDirectory, entry)
  const problems = validatePublishManifest(manifest, entryPath, sourceDirectory)
  if (problems.length > 0) {
    return {
      ok: false,
      refused: `capability package ${name} cannot be published`,
      findings: problems.map(message => ({ severity: 'error', where: name, message })),
    }
  }
  const title = typeof options.title === 'string' && options.title.trim().length > 0
    ? options.title.trim()
    : String(manifest.title)
  const declarations = declarationsOf(manifest)
  const overrides = options.frozenParameters === undefined ? {} : options.frozenParameters
  if (!isObject(overrides)) return { ok: false, refused: '"frozen_parameters" must be an object' }
  const computed = computeFrozenParameters(declarations, overrides)
  if (computed.problems.length > 0) {
    return {
      ok: false,
      refused: `capability package ${name} has invalid fixed parameters`,
      findings: computed.problems.map(message => ({ severity: 'error', where: 'frozen_parameters', message })),
    }
  }
  const sourceText = readFileSync(entryPath, 'utf8')
  sources.delete('manifest.json')
  sources.delete(relative(sourceDirectory, entryPath))
  const dependency = findWorkspaceDependencies(manifest, manifestText, sourceText, entry)
  for (const [file, source] of sources) {
    dependency.evidence.push(...scanLines(source, file, WORKSPACE_PATTERNS))
  }
  const extraEvidence = scanLines(JSON.stringify(computed.frozenParameters, null, 2), 'frozen_parameters', WORKSPACE_PATTERNS)
  const frozenPaths = [...declarations.required, ...declarations.optional].filter(declaration =>
    declaration.kind === 'path' && Object.hasOwn(computed.frozenParameters, declaration.name))
  const reasons = [...new Set([
    ...dependency.reasons,
    ...[...dependency.evidence, ...extraEvidence].map(item => `${item.source}:${item.line} uses ${item.label}`),
    ...frozenPaths.map(declaration => `fixed path input "${declaration.name}" must be supplied at run time for public use`),
  ])]
  const offline = analyzeOffline(manifest, manifestText, sourceText, entry, declarations, computed.frozenParameters, sources)
  const summary: OfflineSummary = {
    aiFree: offline.aiFree,
    offlineCapable: offline.offlineCapable,
    defectsWithoutLlm: offline.defectsWithoutLlm,
    manualInputs: offline.manualInputs,
  }
  if (options.preview === true) {
    return { ok: true, preview: true, publicEligible: reasons.length === 0, reasons, title,
      frozenParameters: computed.frozenParameters, offline: summary }
  }
  if (options.scope === 'public' && reasons.length > 0) {
    return {
      ok: false,
      refused: `cannot publish "${name}" as public: it depends on its workspace`,
      reasons,
      evidence: [...dependency.evidence, ...extraEvidence].slice(0, 40),
      suggestion: 'publish it as private, or remove the workspace dependency and republish',
    }
  }
  const iconSvg = generateIcon(title, name)
  const targetRoot = options.scope === 'public'
    ? resolvePublicRoot(config, options.home)
    : resolvePrivateRoot(workspace)
  mkdirSync(targetRoot, { recursive: true })
  const storeLocks = join(targetRoot, '.locks')
  mkdirSync(storeLocks, { recursive: true })
  let unlock: () => void
  try {
    unlock = await acquireLock(join(storeLocks, `${name}.lock`), config.lockTimeoutMs, options.signal)
  } catch (error) {
    return { ok: false, refused: error instanceof Error ? error.message : String(error) }
  }
  try {
    return commitPublication(options, workspace, targetRoot, manifest, entry, title, iconSvg, computed.frozenParameters, summary)
  } finally {
    unlock()
  }
}

function commitPublication(
  options: PublishFunctionOptions, workspace: string, targetRoot: string,
  manifest: Record<string, unknown>, entry: string, title: string, iconSvg: string,
  frozenParameters: Record<string, unknown>, offline: OfflineSummary,
): Record<string, unknown> {
  const name = options.name
  const sourceDirectory = join(workspace, '.iax', 'workflows', name)
  const target = join(targetRoot, name)
  if (leaves(relative(targetRoot, target))) {
    return { ok: false, refused: `the target escapes its function store: ${target}` }
  }
  const existed = existsSync(target)
  if (existed && options.replace !== true) {
    return {
      ok: false,
      refused: `a ${options.scope} function named "${name}" is already published; pass replace: true to republish`,
    }
  }
  const staging = mkdtempSync(join(targetRoot, '.staging-'))
  try {
    for (const entryName of readdirSync(sourceDirectory)) {
      if (PUBLICATION_RESERVED.has(entryName) || entryName === '__pycache__') continue
      cpSync(join(sourceDirectory, entryName), join(staging, entryName), { recursive: true })
    }
    const hash = workflowSourceSha256(join(staging, entry))
    if (manifest.source_sha256 && hash !== manifest.source_sha256) {
      return { ok: false, refused: `capability package ${name} changed during publication; package the capability again before publishing` }
    }
    writeFileSync(
      join(staging, 'manifest.json'),
      `${JSON.stringify({ ...canonicalManifest(manifest), name, source_sha256: hash }, null, 2)}\n`,
    )
    const metadata: FrozenFunctionMetadata = {
      schema: FUNCTION_SCHEMA,
      name,
      title,
      answers: String(manifest.answers),
      scope: options.scope,
      ...(options.scope === 'private' ? { workspace } : {}),
      version: typeof manifest.version === 'string' ? manifest.version : null,
      entry,
      publishedAt: options.now ?? new Date().toISOString(),
      icon: 'icon.svg',
      frozenParameters,
      offline,
    }
    writeFileSync(join(staging, 'function.json'), `${JSON.stringify(metadata, null, 2)}\n`)
    writeFileSync(join(staging, 'icon.svg'), iconSvg)
    replaceDirectory(staging, target)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return {
    ok: true,
    id: `${options.scope}:${name}`,
    name,
    scope: options.scope,
    title,
    directory: target,
    icon: 'icon.svg',
    replaced: existed,
    frozenParameters,
    offline,
  }
}

export interface ListedFunction {
  readonly id: string
  readonly name: string
  readonly scope: 'private' | 'public'
  readonly title: string
  readonly answers: string
  readonly version: string | null
  readonly publishedAt: string | null
  readonly iconSvg: string
  readonly inputs: DeclarationList
  readonly frozenParameters: Record<string, unknown>
  readonly offline: OfflineSummary
}

function listStore(root: string, scope: 'private' | 'public', warnings: string[], workspace?: string): ListedFunction[] {
  if (!existsSync(root)) return []
  const items: ListedFunction[] = []
  let entries: string[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && isValidFunctionName(entry.name))
      .map(entry => entry.name)
      .sort()
  } catch (error) {
    warnings.push(`${scope} store could not be read: ${String(error)}`)
    return []
  }
  for (const name of entries) {
    const directory = join(root, name)
    const read = metadataOf(directory)
    if (read === null || !matchesStore(read.metadata, scope, name, workspace)) {
      warnings.push(`${scope}:${name} has no readable function.json and manifest.json; skipped`)
      continue
    }
    const { metadata, manifest } = read
    const iconName = typeof metadata.icon === 'string' && /^[A-Za-z0-9._-]+$/.test(metadata.icon)
      && metadata.icon !== '.' && metadata.icon !== '..' ? metadata.icon : 'icon.svg'
    let iconSvg: string
    try {
      iconSvg = readFileSync(join(directory, iconName), 'utf8')
    } catch (_missingIcon) {
      iconSvg = generateIcon(metadata.title || name, name)
    }
    items.push({
      id: `${scope}:${name}`,
      name,
      scope,
      title: metadata.title || String(manifest.title ?? name),
      answers: metadata.answers || String(manifest.answers ?? ''),
      version: metadata.version ?? null,
      publishedAt: metadata.publishedAt ?? null,
      iconSvg,
      inputs: declarationsOf(manifest),
      frozenParameters: metadata.frozenParameters,
      offline: metadata.offline,
    })
  }
  return items
}

/**
 * List the public functions plus the current workspace's private ones.
 * @param options - optional workspace and storage configuration.
 * @returns the visible functions, sorted private-first, and any skipped entry warnings.
 */
export function listFunctions(options: ListFunctionsOptions = {}): { functions: ListedFunction[]; warnings: string[] } {
  const config = options.config ?? {}
  const warnings: string[] = []
  const privateItems = options.workspace === undefined
    ? []
    : listStore(resolvePrivateRoot(options.workspace), 'private', warnings, options.workspace)
  const publicItems = listStore(resolvePublicRoot(config, options.home), 'public', warnings)
  const functions = [...privateItems, ...publicItems]
  functions.sort((left, right) => {
    if (left.scope !== right.scope) return left.scope === 'private' ? -1 : 1
    return left.title.localeCompare(right.title) || left.name.localeCompare(right.name)
  })
  return { functions, warnings }
}

/**
 * List source capability packages available for publication from a local workspace.
 * @param workspace - workspace that owns the source workflow store.
 * @returns active capability package names and display titles, ordered by name.
 */
export function listPublishableWorkflows(workspace: string): { name: string; title: string }[] {
  const root = join(workspace, '.iax', 'workflows')
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name)).flatMap((entry) => {
    if (!entry.isDirectory() || !isValidFunctionName(entry.name)) return []
    try {
      const manifestPath = join(root, entry.name, 'manifest.json')
      if (!lstatSync(manifestPath).isFile()) return []
      const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (!isObject(manifest) || manifest.status === 'draft' || typeof manifest.title !== 'string') return []
      return [{ name: entry.name, title: manifest.title }]
    } catch (_unreadableManifest) {
      return []
    }
  })
}

interface ResolvedFunction {
  readonly id: string
  readonly scope: 'private' | 'public'
  readonly name: string
  readonly root: string
  readonly directory: string
  readonly metadata: FrozenFunctionMetadata
  readonly manifest: Record<string, unknown>
}

function matchesStore(metadata: FrozenFunctionMetadata, scope: 'private' | 'public', name: string, workspace?: string): boolean {
  if (metadata.name !== name || metadata.scope !== scope) return false
  if (scope === 'public') return true
  if (typeof metadata.workspace !== 'string' || workspace === undefined) return false
  try {
    return realpathSync(metadata.workspace) === realpathSync(workspace)
  } catch (_workspaceMissing) {
    return false
  }
}

function resolveStored(
  scope: 'private' | 'public',
  name: string,
  options: InvokeFunctionOptions,
): ResolvedFunction | string {
  const config = options.config ?? {}
  if (!isValidFunctionName(name)) return `"${name}" is not a function name`
  const root = scope === 'public'
    ? resolvePublicRoot(config, options.home)
    : options.workspace === undefined
      ? undefined
      : resolvePrivateRoot(options.workspace)
  if (root === undefined) return 'a private function needs a session workspace'
  const directory = join(root, name)
  if (!existsSync(join(directory, 'function.json'))) {
    return scope === 'private'
      ? `no private function named "${name}" in this workspace`
      : `no public function named "${name}"`
  }
  const read = metadataOf(directory)
  if (read === null || !matchesStore(read.metadata, scope, name, options.workspace)) {
    return `function "${scope}:${name}" is unreadable or belongs to a different workspace`
  }
  return { id: `${scope}:${name}`, scope, name, root, directory, metadata: read.metadata, manifest: read.manifest }
}

function resolveFunction(options: InvokeFunctionOptions): ResolvedFunction | string {
  if (typeof options.id === 'string' && options.id.length > 0) {
    const match = /^(private|public):(.+)$/.exec(options.id)
    if (match === null) return `"${options.id}" is not a function id (expected private:<name> or public:<name>)`
    return resolveStored(match[1] as 'private' | 'public', match[2] as string, options)
  }
  const name = options.name
  if (typeof name !== 'string' || name.length === 0) return 'name a function by id or name'
  if (!isValidFunctionName(name)) return `"${name}" is not a function name`
  if (options.scope === 'private' || options.scope === 'public') {
    return resolveStored(options.scope, name, options)
  }
  if (options.workspace !== undefined) {
    const privateDirectory = join(resolvePrivateRoot(options.workspace), name)
    // A private entry shadows the public one even when unreadable: falling
    // through would silently run a different function than the one named.
    if (existsSync(join(privateDirectory, 'function.json'))) return resolveStored('private', name, options)
  }
  return resolveStored('public', name, options)
}

/** One streamed LLM event, structurally typed so the plugin needs no LLM package runtime import. */
export interface SuggestionStreamEvent {
  readonly type?: string
  readonly text?: string
  readonly reason?: { readonly kind?: string }
}

/** The host LLM service surface used to infer parameter defaults from context. */
export interface SuggestionLlm {
  stream(options: Record<string, unknown>): AsyncIterable<SuggestionStreamEvent>
}

export interface SuggestFunctionOptions {
  readonly id: string
  readonly workspace?: string
  readonly config?: FrozenFunctionConfig
  readonly home?: string | undefined
  readonly provider: string
  readonly model: string
  readonly sessionId?: string
  readonly llm: SuggestionLlm
  readonly messages: readonly unknown[]
  readonly draft?: string
  readonly signal?: AbortSignal
}

const SUGGEST_SYSTEM_PROMPT = [
  'You infer declared input values for a published function from the conversation context.',
  'Return ONLY one JSON object mapping declared input names to inferred values. Omit inputs you cannot determine. Never guess paths, numbers or choices not supported by the context.',
  'Match each input kind: text/path/resource-id/material-label -> string; number -> JSON number; boolean -> true or false; enum -> one of its choices; list -> array of strings (a list with choices accepts only those choices).',
  'An input carrying why_not_inferred may be filled only when the conversation or unsent draft explicitly states its value.',
  'Do not wrap the JSON in prose or markdown fences.',
].join('\n')

function suggestionMessageText(message: unknown): { role: string; text: string } | undefined {
  if (!isObject(message)) return undefined
  const role = typeof message.role === 'string' ? message.role : 'user'
  if (role === 'system') return undefined
  const content = message.content
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      if (isObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
    text = parts.join('\n')
  }
  const trimmed = text.trim()
  return trimmed === '' ? undefined : { role, text: trimmed }
}

function suggestionConversation(messages: readonly unknown[], draft?: string): string {
  const lines: string[] = []
  for (const message of messages) {
    const entry = suggestionMessageText(message)
    if (entry === undefined) continue
    const clipped = entry.text.length > 2000 ? `${entry.text.slice(0, 2000)}…` : entry.text
    lines.push(`${entry.role}: ${clipped}`)
  }
  const draftText = draft?.trim() ?? ''
  if (draftText !== '') lines.push(`user draft (unsent): ${draftText.slice(0, 2000)}`)
  const joined = lines.slice(-16).join('\n')
  return joined.length > 12000 ? joined.slice(-12000) : joined
}

function parseSuggestionJson(text: string): Record<string, unknown> | undefined {
  let trimmed = text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  if (fenced !== null) trimmed = fenced[1] ?? ''
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1))
    return isObject(parsed) ? parsed : undefined
  } catch (_invalidJson) {
    return undefined
  }
}

/**
 * Infer declared input defaults from the conversation context with a tool-free
 * one-shot LLM call. Values are validated against the manifest declarations;
 * anything malformed or unsupported is dropped instead of prefilled.
 * @param options - function reference, model route, conversation messages and cancellation.
 * @returns validated inferred arguments, or an empty record when none could be inferred.
 */
export async function suggestFunctionValues(options: SuggestFunctionOptions): Promise<Record<string, unknown>> {
  const resolved = resolveFunction({
    id: options.id,
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    ...(options.config === undefined ? {} : { config: options.config }),
    ...(options.home === undefined ? {} : { home: options.home }),
  })
  if (typeof resolved === 'string') return {}
  const declarations = declarationsOf(resolved.manifest)
  const frozen = isObject(resolved.metadata.frozenParameters) ? resolved.metadata.frozenParameters : {}
  const candidates = [...declarations.required, ...declarations.optional]
    .filter(declaration => !Object.hasOwn(frozen, declaration.name))
  if (candidates.length === 0) return {}
  const conversation = suggestionConversation(options.messages, options.draft)
  if (conversation === '') return {}
  const payload = {
    function: { title: resolved.metadata.title || resolved.name, answers: resolved.metadata.answers || '' },
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    inputs: candidates.map(declaration => ({
      name: declaration.name,
      kind: declaration.kind,
      required: declaration.required,
      means: declaration.means,
      ...(declaration.choices === undefined ? {} : { choices: declaration.choices }),
      ...(declaration.default === undefined ? {} : { default: declaration.default }),
      ...(declaration.suggested === undefined ? {} : { suggested: declaration.suggested }),
      ...(declaration.note === undefined ? {} : { note: declaration.note }),
      ...(declaration.why_not_inferred === undefined ? {} : { why_not_inferred: declaration.why_not_inferred }),
    })),
    frozen,
    conversation,
  }
  const request: Record<string, unknown> = {
    provider: options.provider,
    model: options.model,
    system: SUGGEST_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(payload) }] }],
    temperature: 0,
    maxTokens: 800,
    purpose: 'iax-frozen-function-suggest',
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }
  let text = ''
  try {
    for await (const chunk of options.llm.stream(request)) {
      if (options.signal?.aborted) return {}
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
        if (text.length > 32000) return {}
      } else if (chunk.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind === 'error' || kind === 'aborted') return {}
      }
    }
  } catch (_suggestionFailed) {
    return {}
  }
  const parsed = parseSuggestionJson(text)
  if (parsed === undefined) return {}
  const byName = new Map(candidates.map(declaration => [declaration.name, declaration]))
  const values: Record<string, unknown> = {}
  for (const [name, raw] of Object.entries(parsed)) {
    const declaration = byName.get(name)
    if (declaration === undefined) continue
    let value = raw
    if (declaration.kind === 'number' && typeof value === 'string' && value.trim() !== ''
        && Number.isFinite(Number(value))) value = Number(value)
    if (declaration.kind === 'boolean' && (value === 'true' || value === 'false')) value = value === 'true'
    if (value === null || value === undefined) continue
    if (valueProblems(declaration, value).length > 0) continue
    values[name] = value
  }
  return values
}

function questionOf(declaration: InputDeclaration): Record<string, unknown> {
  const choices = declaration.choices === undefined ? [] : [...declaration.choices]
  const suggested = declaration.suggested !== undefined
    ? declaration.suggested
    : declaration.default !== undefined
      ? declaration.default
      : choices.length > 0 ? choices[0] : null
  const question: Record<string, unknown> = {
    parameter: declaration.name,
    kind: declaration.kind,
    means: declaration.means,
    suggested,
    choices,
  }
  if (declaration.why_not_inferred !== undefined) question.reason = declaration.why_not_inferred
  return question
}

/**
 * Run one published function, merging its fixed parameters first.
 * @param options - the function reference, supplied arguments, workspace and deployment config.
 * @returns a value: `needs_input` with questions, a refusal, or the bridge's report.
 */
export async function invokeFunction(options: InvokeFunctionOptions): Promise<Record<string, unknown>> {
  const selected = resolveFunction(options)
  if (typeof selected === 'string') return { ok: false, refused: selected }
  const locks = join(selected.root, '.locks')
  mkdirSync(locks, { recursive: true })
  let unlock: () => void
  try {
    unlock = await acquireLock(join(locks, `${selected.name}.lock`), options.config?.lockTimeoutMs, options.signal)
  } catch (error) {
    return { ok: false, refused: error instanceof Error ? error.message : String(error) }
  }
  try {
    const resolved = resolveStored(selected.scope, selected.name, options)
    if (typeof resolved === 'string') return { ok: false, refused: resolved }
    return await invokeStoredFunction(resolved, options)
  } finally {
    unlock()
  }
}

/**
 * Delete one published private or public function copy under its per-function
 * lock, so a running invocation finishes first and no concurrent replacement
 * is removed by mistake. The source capability package is left untouched.
 * @param options - the function reference, workspace and storage configuration.
 * @returns a value: `{ ok: true, id, name, scope, title, directory }` or a refusal.
 */
export async function deleteFunction(options: InvokeFunctionOptions): Promise<Record<string, unknown>> {
  const selected = resolveFunction(options)
  if (typeof selected === 'string') return { ok: false, refused: selected }
  const locks = join(selected.root, '.locks')
  mkdirSync(locks, { recursive: true })
  let unlock: () => void
  try {
    unlock = await acquireLock(join(locks, `${selected.name}.lock`), options.config?.lockTimeoutMs, options.signal)
  } catch (error) {
    return { ok: false, refused: error instanceof Error ? error.message : String(error) }
  }
  try {
    const resolved = resolveStored(selected.scope, selected.name, options)
    if (typeof resolved === 'string') return { ok: false, refused: resolved }
    rmSync(resolved.directory, { recursive: true, force: false })
    return {
      ok: true, id: resolved.id, name: resolved.name, scope: resolved.scope,
      title: resolved.metadata.title, directory: resolved.directory,
    }
  } catch (error) {
    return { ok: false, refused: `could not delete ${selected.id}: ${error instanceof Error ? error.message : String(error)}` }
  } finally {
    unlock()
  }
}

interface ExistingOutputFile {
  readonly path: string
  readonly mtimeMs: number
}

/** Allow filesystem timestamp granularity when deciding whether a run wrote a file. */
const OUTPUT_FRESH_TOLERANCE_MS = 2_000
const OUTPUT_KEY_PATTERN = /output|result|artifact|created|written|saved|generated|export|deliverable|product/i

function existingOutputFile(candidate: string): ExistingOutputFile | undefined {
  try {
    const resolved = resolve(candidate)
    const info = statSync(resolved)
    return info.isFile() ? { path: resolved, mtimeMs: info.mtimeMs } : undefined
  } catch (_missing) {
    return undefined
  }
}

function resolveOutputPath(raw: unknown, bases: readonly string[]): ExistingOutputFile | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const value = raw.trim()
  if (isAbsolute(value)) return existingOutputFile(value)
  for (const base of bases) {
    const found = existingOutputFile(join(base, value))
    if (found !== undefined) return found
  }
  return undefined
}

function isOutputKey(key: string): boolean {
  const lower = key.toLowerCase()
  return lower === 'out' || lower === 'files' || lower === 'paths' || OUTPUT_KEY_PATTERN.test(lower)
}

function outputFileEntry(path: string, workspace: string, role: string): Record<string, unknown> {
  const within = relative(workspace, path)
  const shown = within !== '' && !leaves(within) ? within.split(sep).join('/') : path
  return { path, relative: shown, ...(role === '' ? {} : { role }) }
}

/**
 * Files a successful report names as its products: `run.result_path`,
 * `result_path`, `artifacts` (strings or `{ path, role }`), and `out`, plus
 * output-like fields (`output_path`, `created_files`, nested variants) and any
 * other report string pointing at a regular file written during this run.
 * Paths resolve against the result file's directory first and the workspace
 * second; input paths that already existed before the run stay out of the list.
 */
function collectOutputFiles(
  answer: Record<string, unknown>,
  workspace: string,
  startedAt: number,
): Record<string, unknown>[] {
  if (answer.ok !== true || !isObject(answer.report)) return []
  const report = answer.report
  const files: Record<string, unknown>[] = []
  const seen = new Set<string>()
  const add = (raw: unknown, bases: readonly string[], role: string, requireFresh: boolean): string | undefined => {
    const found = resolveOutputPath(raw, bases)
    if (found === undefined) return undefined
    if (requireFresh && found.mtimeMs < startedAt - OUTPUT_FRESH_TOLERANCE_MS) return undefined
    if (!seen.has(found.path)) {
      seen.add(found.path)
      files.push(outputFileEntry(found.path, workspace, role))
    }
    return found.path
  }
  const run = isObject(report.run) ? report.run : undefined
  const runResult = run === undefined ? undefined : add(run.result_path, [workspace], 'result', false)
  const topResult = add(report.result_path, [workspace], 'result', false)
  const resultFile = runResult ?? topResult
  const ownerBases = resultFile === undefined ? [workspace] : [dirname(resultFile), workspace]
  if (Array.isArray(report.artifacts)) {
    for (const artifact of report.artifacts) {
      if (typeof artifact === 'string') {
        add(artifact, ownerBases, '', false)
        continue
      }
      if (!isObject(artifact)) continue
      add(artifact.path, ownerBases, typeof artifact.role === 'string' ? artifact.role : '', false)
    }
  }
  add(report.out, ownerBases, '', false)
  const visit = (value: unknown, key: string, inheritedOutput: boolean, depth: number): void => {
    if (depth > 8) return
    const outputContext = inheritedOutput || isOutputKey(key)
    if (typeof value === 'string') {
      add(value, ownerBases, '', !outputContext)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key, outputContext, depth + 1)
      return
    }
    if (!isObject(value)) return
    if (outputContext && typeof value.path === 'string') {
      add(value.path, ownerBases, typeof value.role === 'string' ? value.role : '', false)
    }
    for (const [childKey, child] of Object.entries(value)) {
      visit(child, childKey, outputContext, depth + 1)
    }
  }
  visit(report, '', false, 0)
  return files
}

async function invokeStoredFunction(resolved: ResolvedFunction, options: InvokeFunctionOptions): Promise<Record<string, unknown>> {
  const declarations = declarationsOf(resolved.manifest)
  const all = [...declarations.required, ...declarations.optional]
  const byName = new Map(all.map(declaration => [declaration.name, declaration]))
  const supplied = options.arguments === undefined ? {} : options.arguments
  if (!isObject(supplied)) return { ok: false, refused: '"arguments" must be an object' }
  const frozen = isObject(resolved.metadata.frozenParameters) ? resolved.metadata.frozenParameters : {}
  const merged = definedEntries({ ...frozen, ...supplied })
  const problems: string[] = []
  for (const [name, value] of Object.entries(merged)) {
    const declaration = byName.get(name)
    if (declaration === undefined) {
      problems.push(`unknown input "${name}"; declared inputs are ${all.map(item => item.name).join(', ') || 'none'}`)
      continue
    }
    for (const message of valueProblems(declaration, value)) problems.push(message)
  }
  if (problems.length > 0) {
    return {
      ok: false,
      function: resolved.id,
      refused: `invalid arguments for ${resolved.id}`,
      findings: problems.map(message => ({ severity: 'error', where: resolved.id, message })),
    }
  }
  const missing = declarations.required
    .filter((declaration) => {
      const value = Object.hasOwn(merged, declaration.name) ? merged[declaration.name] : undefined
      return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
    })
    .map(declaration => declaration.name)
  if (missing.length > 0) {
    const byDeclaredName = new Map(declarations.required.map(declaration => [declaration.name, declaration]))
    return {
      ok: false,
      function: resolved.id,
      workflow: resolved.name,
      needs_input: true,
      missing,
      questions: missing.map(name => questionOf(byDeclaredName.get(name) as InputDeclaration)),
      refused: `missing required inputs: ${missing.join(', ')}`,
    }
  }
  let workspace = options.workspace
  if (workspace === undefined) {
    const runs = join(resolved.root, '.runs')
    mkdirSync(runs, { recursive: true })
    workspace = mkdtempSync(join(runs, `${resolved.name}-`))
  }
  try {
    const startedAt = Date.now()
    const answer = await callWorkflowRun({
      directory: resolved.root,
      name: resolved.name,
      arguments: merged,
      workspace,
      config: options.config ?? {},
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    return { ...answer, function: resolved.id, scope: resolved.scope,
      title: resolved.metadata.title || resolved.name,
      files: collectOutputFiles(answer, workspace, startedAt),
      ...(options.workspace === undefined ? { workspace } : {}) }
  } catch (error) {
    if (error instanceof FrozenFunctionUnavailableError) throw error
    throw new FrozenFunctionUnavailableError(error instanceof Error ? error.message : String(error))
  }
}
