/** Task-scoped local analysis discovery and execution. @module */

import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import {
  ToolArgsError,
  validateJsonSchemaValue,
  type JsonSchemaNode,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { geometryMeasurementResult, type IaxGeometryMeasurement } from './geometry.js'
import { runIsolatedProgram, type IsolatedProgramRunner } from './program.js'
import { projectDomain, resolveSessionProject } from './python.js'
import type { IaxAlgorithmDomain, IaxAlgorithmProvider } from './router.js'

/** Names of the two task-scoped analysis entry points. */
export const ANALYSIS_DISCOVER = 'iax_analysis_discover'
export const ANALYSIS_RUN = 'iax_analysis_run'

/** One direct interface a domain bridge can publish for discovery. */
export interface IaxAnalysisCapability {
  /** Interface id; the registry prefixes it with the domain when absent. */
  id: string
  title: string
  summary: string
  keywords: readonly string[]
  /** Project extensions served by the capability, if project-bound. */
  project_types?: readonly string[]
  /** JSON schema of the arguments accepted by the execution entry. */
  parameters: JsonSchemaNode
  outputs?: readonly string[]
  /** Execute one matched interface. `args` is already validated and project paths are resolved. */
  execute(args: Record<string, unknown>, exec: ToolRunContext): Promise<unknown>
}

/** One composable base algorithm returned by the fallback discovery mode. */
export interface IaxAnalysisBaseAlgorithm {
  id: string
  title?: string
  summary?: string
  doc?: string
  call_kind?: string
  python_direct?: string
  arguments?: JsonSchemaNode
  [key: string]: unknown
}

type MeasurementKind = 'distance' | 'surface-difference' | 'pipe-quantities' | 'resource-quantities'

interface MeasurementTemplate {
  kind: MeasurementKind
  domains: readonly IaxAlgorithmDomain[]
  title: string
  summary: string
  keywords: readonly string[]
  outputs?: readonly string[]
  properties: Record<string, JsonSchemaNode>
  required: string[]
  build(args: Record<string, unknown>): IaxGeometryMeasurement
}

const DOMAIN_PROJECT_TYPES: Readonly<Record<IaxAlgorithmDomain, readonly string[]>> = {
  iam: ['.iam', '.iamh'],
  iac: ['.iac', '.iach'],
  iaa: ['.iaa', '.iaah'],
}

const DOMAIN_ALIASES: Readonly<Record<IaxAlgorithmDomain, readonly string[]>> = {
  iam: ['iam', 'mine', 'mining', '矿', '矿山'],
  iac: ['iac', 'civil', '土建', '土木'],
  iaa: ['iaa', 'architecture', 'building', '建筑'],
}

const projectPathProperty: JsonSchemaNode = {
  type: 'string',
  description: 'Project file inside the session workspace. Optional when discover received project_path.',
}

const stringId = (description: string): JsonSchemaNode => ({ type: 'string', description })

const MEASUREMENT_TEMPLATES: readonly MeasurementTemplate[] = [
  {
    kind: 'distance',
    domains: ['iam'],
    title: '对象最小距离',
    summary: '测量两个项目对象之间的最小距离，并报告是否在容差内相交。',
    keywords: ['距离', '间距', '净距', '最小距离', '相交', 'distance', 'intersect', 'tolerance'],
    outputs: ['distance_m', 'within_tolerance'],
    properties: {
      first_id: stringId('第一个对象的稳定 ID。'),
      second_id: stringId('第二个对象的稳定 ID。'),
      tolerance_m: { type: 'number', description: '距离容差（米），可选。' },
    },
    required: ['first_id', 'second_id'],
    build: args => ({
      kind: 'distance',
      first_id: args.first_id as never,
      second_id: args.second_id as never,
      ...(args.tolerance_m === undefined ? {} : { tolerance_m: args.tolerance_m as number }),
    }),
  },
  {
    kind: 'surface-difference',
    domains: ['iam', 'iac'],
    title: '现状与设计地表挖填方',
    summary: '比较现状地表与设计地表，计算挖方量、填方量、净体积、厚度统计和共同覆盖面积。',
    keywords: ['地表', '表面', '现状', '设计', '挖填', '挖方', '填方', '方量', '土方', '体积', '共同覆盖',
      '覆盖面积', '覆盖率', '地形', 'surface', 'difference', 'cut', 'fill', 'volume', 'earthwork', 'coverage',
      'terrain', 'existing', 'design'],
    outputs: ['cut_m3', 'fill_m3', 'common_m2', 'coverage_ratio'],
    properties: {
      existing_id: stringId('现状地表对象 ID。'),
      design_id: stringId('设计地表对象 ID。'),
    },
    required: ['existing_id', 'design_id'],
    build: args => ({
      kind: 'surface-difference',
      existing_id: args.existing_id as never,
      design_id: args.design_id as never,
    }),
  },
  {
    kind: 'pipe-quantities',
    domains: ['iac'],
    title: '管网工程量',
    summary: '量测管网中指定管段的长度、水平投影和坡度等工程量。',
    keywords: ['管网', '管段', '管线', '管道', '工程量', 'pipe', 'network', 'quantity', 'grade'],
    outputs: ['length_m', 'horizontal_m', 'falling_grade'],
    properties: {
      network_id: stringId('管网对象 ID。'),
      pipe_id: stringId('管段对象 ID。'),
    },
    required: ['network_id', 'pipe_id'],
    build: args => ({
      kind: 'pipe-quantities',
      network_id: args.network_id as never,
      pipe_id: args.pipe_id as never,
    }),
  },
  {
    kind: 'resource-quantities',
    domains: ['iaa'],
    title: '建筑构件工程量',
    summary: '量测指定建筑资源类别的面积、体积、长度和构件数量。',
    keywords: ['建筑', '构件', '资源', '墙体', '楼板', '空间', '面积', '体积', 'resource', 'quantity',
      'wall', 'slab', 'space', 'member', 'area', 'volume'],
    outputs: ['length_m', 'area_m2', 'volume_m3', 'face_count'],
    properties: {
      resource_kind: stringId('资源类型，例如 wall、slab、space 或 structural_member。'),
      resource_id: stringId('资源对象 ID。'),
    },
    required: ['resource_kind', 'resource_id'],
    build: args => ({
      kind: 'resource-quantities',
      resource_kind: args.resource_kind as string,
      resource_id: args.resource_id as never,
    }),
  },
]

interface MatchedCapability {
  interface: string
  domain: IaxAlgorithmDomain
  title: string
  summary: string
  keywords: readonly string[]
  parameters: JsonSchemaNode
  outputs?: readonly string[]
  requiresProject: boolean
  execute(args: Record<string, unknown>, exec: ToolRunContext): Promise<unknown>
}

interface ProjectStamp {
  size: number
  mtimeMs: number
}

const TASK_TTL_MS = 60 * 60 * 1000

interface AnalysisTask {
  id: string
  agent: string
  mode: 'direct' | 'compose'
  domain?: IaxAlgorithmDomain
  project?: string
  projectStamp?: ProjectStamp
  capabilities: Map<string, MatchedCapability>
  baseAlgorithms: IaxAnalysisBaseAlgorithm[]
  createdAt: number
}

function projectStamp(path: string | undefined): ProjectStamp | undefined {
  if (path === undefined) return undefined
  try {
    const info = statSync(path)
    return { size: info.size, mtimeMs: info.mtimeMs }
  } catch {
    return undefined
  }
}

function stampMatches(left: ProjectStamp | undefined, right: ProjectStamp | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.size === right.size && left.mtimeMs === right.mtimeMs
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function clip(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum - 1)}…`
}

function agentKeyOf(agent: unknown): string {
  const target = agent as { id?: unknown } | undefined
  return typeof target?.id === 'string' ? target.id : ''
}

function agentKey(exec: ToolRunContext): string {
  return agentKeyOf(exec.agent)
}

function normalizeDomain(value: unknown): IaxAlgorithmDomain | undefined {
  if (typeof value !== 'string') return undefined
  const key = value.trim().toLowerCase().replace(/^\./u, '')
  if (key === 'iam' || key === 'iac' || key === 'iaa') return key
  for (const domain of ['iam', 'iac', 'iaa'] as const) {
    if (DOMAIN_ALIASES[domain].some(alias => alias.toLowerCase() === key)
      || DOMAIN_PROJECT_TYPES[domain].some(extension => extension.slice(1) === key)) return domain
  }
  return undefined
}

function projectArgumentSchema(properties: Record<string, JsonSchemaNode>, required: readonly string[]): JsonSchemaNode {
  return {
    type: 'object',
    properties: { project_path: { ...projectPathProperty }, ...properties },
    required: [...required],
    additionalProperties: false,
  }
}

function keywordsForGoal(goal: string, keywords: readonly string[]): number {
  const normalized = goal.toLowerCase()
  let score = 0
  for (const keyword of keywords) {
    const item = keyword.toLowerCase()
    if (item.length === 0 || !normalized.includes(item)) continue
    score += /^[a-z0-9_.-]+$/u.test(item) ? Math.max(2, item.length) : item.length * 2
  }
  return score
}

/** Score a catalog entry by how much of the goal appears in its route, title and text. */
function entryScore(goal: string, entry: Record<string, unknown>): number {
  const haystack = [entry.id, entry.title, entry.brief, entry.summary, entry.route]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase()
  const chunks = goal.toLowerCase().split(/[\s,，。；;、/|()（）]+/u).filter(Boolean)
  let score = 0
  for (const chunk of chunks) {
    if (chunk.length >= 2 && haystack.includes(chunk)) score += chunk.length * 2
    for (const word of chunk.match(/[a-z][a-z0-9_.-]{1,}/gu) ?? []) {
      if (haystack.includes(word)) score += word.length
    }
  }
  return score
}

function catalogEntryDocs(provider: IaxAlgorithmProvider, goal: string, exec: ToolRunContext): Promise<IaxAnalysisBaseAlgorithm[]> {
  const recordsOf = (value: unknown): Record<string, unknown>[] => {
    if (!Array.isArray(value)) return []
    const result: Record<string, unknown>[] = []
    for (const item of value) {
      const row = record(item)
      if (row !== undefined) result.push(row)
    }
    return result
  }
  const extractEntries = (value: unknown): Record<string, unknown>[] => {
    const body = record(value)
    if (body === undefined) return []
    if (Array.isArray(body.entries)) return recordsOf(body.entries)
    if (Array.isArray(body.families)) {
      return recordsOf(body.families).flatMap(group => recordsOf(group.entries))
    }
    return []
  }
  return (async () => {
    const queries: string[] = [goal.trim()]
    const words = goal.toLowerCase().match(/[a-z][a-z0-9_.-]{1,}/gu) ?? []
    if (words.length > 0) queries.push(words.join(' '))
    let entries: Record<string, unknown>[] = []
    let searched = false
    for (const query of [...new Set(queries.filter(item => item.length > 0))]) {
      try {
        entries = extractEntries(await provider.search({ query }, exec))
      } catch {
        entries = []
      }
      if (entries.length > 0) {
        searched = true
        break
      }
    }
    if (entries.length === 0) {
      try {
        entries = extractEntries(await provider.search({}, exec))
      } catch {
        entries = []
      }
    }
    const scored = entries
      .filter(entry => typeof entry.id === 'string')
      .map(entry => ({ entry, score: entryScore(goal, entry) }))
      .filter(item => searched || item.score > 0)
      .sort((left, right) => right.score - left.score || String(left.entry.id).localeCompare(String(right.entry.id)))
    const selected = scored.slice(0, 3).map(item => item.entry)
    const docs: IaxAnalysisBaseAlgorithm[] = []
    for (const entry of selected) {
      const id = String(entry.id)
      let detail: Record<string, unknown> = {}
      try {
        detail = record(await provider.describe({ id }, exec)) ?? {}
      } catch {
        detail = {}
      }
      if (detail.ok === false) continue
      const described = record(detail.entry) ?? detail
      if (described.ok === false) continue
      const doc = text(described.doc) ?? text(entry.doc)
      docs.push({
        id,
        domain: undefined,
        title: text(described.title) ?? text(entry.title) ?? id,
        summary: text(described.summary) ?? text(entry.brief) ?? text(entry.summary) ?? '',
        ...(doc === undefined ? {} : { doc: clip(doc, 1200) }),
        ...(text(described.call_kind) ?? text(entry.call_kind)
          ? { call_kind: String(text(described.call_kind) ?? text(entry.call_kind)) } : {}),
        ...(text(described.python_direct) ?? text(entry.python_direct)
          ? { python_direct: String(text(described.python_direct) ?? text(entry.python_direct)) } : {}),
        ...(record(detail.arguments) === undefined ? {} : { arguments: record(detail.arguments) as JsonSchemaNode }),
      })
    }
    return docs
  })()
}

async function baseAlgorithmsForGoal(
  providers: ReadonlyMap<IaxAlgorithmDomain, IaxAlgorithmProvider>,
  domains: readonly IaxAlgorithmDomain[],
  goal: string,
  exec: ToolRunContext,
): Promise<IaxAnalysisBaseAlgorithm[]> {
  const found: IaxAnalysisBaseAlgorithm[] = []
  for (const domain of domains) {
    const provider = providers.get(domain)
    if (provider === undefined) continue
    let items: IaxAnalysisBaseAlgorithm[] = []
    if (provider.baseAlgorithms !== undefined) {
      try {
        items = [...await provider.baseAlgorithms({ goal }, exec)]
      } catch {
        items = []
      }
    }
    if (items.length === 0) items = await catalogEntryDocs(provider, goal, exec)
    for (const item of items.slice(0, 4)) {
      found.push({ ...item, domain })
    }
  }
  const unique = new Map<string, IaxAnalysisBaseAlgorithm>()
  for (const item of found) if (!unique.has(item.id)) unique.set(item.id, item)
  return [...unique.values()].slice(0, 6)
}

function staticCapabilities(
  providers: ReadonlyMap<IaxAlgorithmDomain, IaxAlgorithmProvider>,
  domains: readonly IaxAlgorithmDomain[],
): MatchedCapability[] {
  const capabilities: MatchedCapability[] = []
  for (const template of MEASUREMENT_TEMPLATES) {
    for (const domain of template.domains) {
      if (!domains.includes(domain)) continue
      const provider = providers.get(domain)
      const measure = provider?.measure
      if (measure === undefined) continue
      const interfaceId = `${domain}.${template.kind}`
      capabilities.push({
        interface: interfaceId,
        domain,
        title: template.title,
        summary: template.summary,
        keywords: template.keywords,
        parameters: projectArgumentSchema(template.properties, template.required),
        ...(template.outputs === undefined ? {} : { outputs: template.outputs }),
        requiresProject: true,
        async execute(args, exec) {
          const project = args.project_path
          if (typeof project !== 'string' || project.length === 0) {
            throw new ToolArgsError(['project_path is required for this measurement.'])
          }
          if (args.tolerance_m !== undefined
            && (typeof args.tolerance_m !== 'number' || !Number.isFinite(args.tolerance_m) || args.tolerance_m < 0)) {
            throw new ToolArgsError(['Use a nonnegative tolerance in metres.'])
          }
          const measurement = template.build(args)
          const result = await measure(project, measurement, exec)
          return geometryMeasurementResult(result, domain, measurement)
        },
      })
    }
  }
  return capabilities
}

async function providerCapabilities(
  providers: ReadonlyMap<IaxAlgorithmDomain, IaxAlgorithmProvider>,
  domains: readonly IaxAlgorithmDomain[],
  exec: ToolRunContext,
  projectExtension?: string,
): Promise<MatchedCapability[]> {
  const capabilities: MatchedCapability[] = []
  for (const domain of domains) {
    const provider = providers.get(domain)
    if (provider?.capabilities === undefined) continue
    let entries: readonly IaxAnalysisCapability[]
    try {
      entries = await provider.capabilities(exec)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (projectExtension !== undefined && entry.project_types !== undefined
        && !entry.project_types.includes(projectExtension)) continue
      const interfaceId = entry.id.startsWith(`${domain}.`) ? entry.id : `${domain}.${entry.id}`
      capabilities.push({
        interface: interfaceId,
        domain,
        title: entry.title,
        summary: entry.summary,
        keywords: entry.keywords,
        parameters: entry.parameters,
        ...(entry.outputs === undefined ? {} : { outputs: entry.outputs }),
        requiresProject: false,
        execute: (args, callExec) => entry.execute(args, callExec),
      })
    }
  }
  return capabilities
}

function responseValue(value: unknown): Record<string, unknown> {
  const body = record(value)
  if (body === undefined) throw new HarnessError('The local analysis returned an invalid result.', 'IAX_ANALYSIS_RESULT_INVALID')
  return body
}

/**
 * Build the two task-scoped analysis tools over the live domain providers.
 * @param ctx - Plugin scope for the isolated program runner.
 * @param runner - Program runner configuration, when compose execution is enabled.
 * @param providers - Live domain providers registered by the bridges.
 * @param onTaskCreated - Callback that exposes the execution entry after the first discovery.
 * @returns Discovery and execution tool definitions.
 */
export interface AnalysisLegacyGuard {
  (execution: { name: string; arguments: unknown; agent?: unknown }): string | undefined
}

export function analysisTools(
  ctx: Context,
  runner: IsolatedProgramRunner | undefined,
  providers: ReadonlyMap<IaxAlgorithmDomain, IaxAlgorithmProvider>,
  onTaskCreated: (exec: ToolRunContext) => void,
  options: { requireTaskGrant?: boolean } = {},
): [ToolDefinition, ToolDefinition, AnalysisLegacyGuard] {
  const requireTaskGrant = options.requireTaskGrant !== false
  const tasks = new Map<string, AnalysisTask>()
  const pruneTasks = (): void => {
    const now = Date.now()
    for (const task of tasks.values()) {
      if (now - task.createdAt > TASK_TTL_MS) tasks.delete(task.id)
    }
    if (tasks.size <= 64) return
    const ordered = [...tasks.values()].sort((left, right) => left.createdAt - right.createdAt)
    for (const task of ordered.slice(0, tasks.size - 64)) tasks.delete(task.id)
  }
  const taskOf = (id: string, exec: ToolRunContext): AnalysisTask | undefined => {
    pruneTasks()
    const task = tasks.get(id)
    if (task === undefined || task.agent !== agentKey(exec)) return undefined
    if (task.project !== undefined && task.projectStamp !== undefined
      && !stampMatches(task.projectStamp, projectStamp(task.project))) {
      tasks.delete(task.id)
      return undefined
    }
    return task
  }

  const discoverParameters: JsonSchemaNode = {
    type: 'object',
    properties: {
      goal: {
        type: 'string',
        description: 'One short sentence describing what must be computed locally, such as comparing existing and design surfaces for cut/fill volume and common coverage.',
      },
      project_path: { type: 'string', description: 'Optional project file inside the session workspace; its extension restricts engineering type.' },
      project_type: { type: 'string', description: 'Optional engineering type: iam, iac, iaa, or a project extension such as .iam.' },
    },
    required: ['goal'],
    additionalProperties: false,
  }

  const runParameters: JsonSchemaNode = {
    type: 'object',
    properties: {
      task_id: { type: 'string', description: 'Task id returned by iax_analysis_discover.' },
      interface: { type: 'string', description: 'One interface id matched by that discovery call, or compose.' },
      arguments: { type: 'object', additionalProperties: true, description: 'Arguments for the matched interface.' },
    },
    required: ['task_id', 'interface'],
    additionalProperties: false,
  }

  const discoverTool: ToolDefinition = {
    name: ANALYSIS_DISCOVER,
    description:
      'First step for every local analysis task. State what needs to be calculated; the local matcher returns only the matching interface ids and their argument schemas for this task, or composable base-algorithm documentation when no direct interface exists. Execution only accepts interfaces matched by this call.',
    parameters: { ...discoverParameters },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    presentCall: args => ({ card: 'generic', title: `Discover local analysis: ${(args as { goal?: string })?.goal ?? ''}` }),
    async execute(input, exec) {
      exec.signal.throwIfAborted()
      const violations = validateJsonSchemaValue(discoverParameters, input, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
      const request = input as { goal: string; project_path?: string; project_type?: string }
      const goal = request.goal.trim()
      if (goal.length === 0 || goal.length > 1000) throw new ToolArgsError(['goal must be a non-empty sentence of at most 1000 characters.'])
      let project: string | undefined
      if (request.project_path !== undefined) {
        project = await resolveSessionProject(exec.agent?.session.header.cwd, request.project_path)
      }
      const inferred = project === undefined ? undefined : projectDomain(project)
      if (project !== undefined && inferred === undefined) throw new ToolArgsError(['Choose an IAM, IAC, or IAA project file.'])
      const requested = request.project_type === undefined ? undefined : normalizeDomain(request.project_type)
      if (request.project_type !== undefined && requested === undefined) {
        throw new ToolArgsError(['project_type must be iam, iac, iaa, or a matching project extension.'])
      }
      if (inferred !== undefined && requested !== undefined && inferred !== requested) {
        return { ok: false, refused: 'project_type does not match the project file extension.' }
      }
      const domain = requested ?? inferred
      if (domain !== undefined && !providers.has(domain)) {
        return { ok: false, refused: `No ${domain} algorithm bridge is available in this profile.` }
      }
      const domains: IaxAlgorithmDomain[] = domain === undefined ? ['iam', 'iac', 'iaa'] : [domain]

      const projectExtension = project === undefined ? undefined : extname(project).toLowerCase()
      const capabilitiesById = new Map<string, MatchedCapability>()
      for (const capability of [
        ...staticCapabilities(providers, domains),
        ...(await providerCapabilities(providers, domains, exec, projectExtension)),
      ]) {
        if (!capabilitiesById.has(capability.interface)) capabilitiesById.set(capability.interface, capability)
      }
      const candidates = [...capabilitiesById.values()]
      const scored = candidates
        .map(capability => ({ capability, score: keywordsForGoal(goal, [
          ...capability.keywords, capability.title, capability.summary, capability.interface,
        ]) }))
        .filter(item => item.score > 0)
        .sort((left, right) => right.score - left.score || left.capability.interface.localeCompare(right.capability.interface))
        .slice(0, 5)
      const matches = scored.map(item => item.capability)

      const stamp = projectStamp(project)
      const task: AnalysisTask = {
        id: randomUUID(),
        agent: agentKey(exec),
        mode: matches.length > 0 ? 'direct' : 'compose',
        ...(domain === undefined ? {} : { domain }),
        ...(project === undefined ? {} : { project }),
        ...(stamp === undefined ? {} : { projectStamp: stamp }),
        capabilities: new Map(matches.map(capability => [capability.interface, capability])),
        baseAlgorithms: [],
        createdAt: Date.now(),
      }
      if (matches.length > 0) {
        tasks.set(task.id, task)
        pruneTasks()
        onTaskCreated(exec)
        return {
          ok: true,
          task_id: task.id,
          mode: 'direct',
          matches: matches.map(capability => ({
            interface: capability.interface,
            title: capability.title,
            summary: capability.summary,
            parameters: capability.parameters,
            ...(capability.outputs === undefined ? {} : { outputs: capability.outputs }),
          })),
          ...(project === undefined ? {} : { project_bound: true }),
          guidance: 'Use only the listed interfaces. Call iax_analysis_run with task_id, interface and arguments once the required object ids are known.',
        }
      }

      const baseAlgorithms = await baseAlgorithmsForGoal(providers, domains, goal, exec)
      task.baseAlgorithms = baseAlgorithms
      tasks.set(task.id, task)
      pruneTasks()
      onTaskCreated(exec)
      return {
        ok: true,
        task_id: task.id,
        mode: 'compose',
        matches: [],
        base_algorithms: baseAlgorithms,
        ...(project === undefined ? {} : { project_bound: true }),
        guidance: baseAlgorithms.length === 0
          ? 'No direct interface or base algorithm matched this goal. Refine the goal or provide another local input.'
          : 'No direct interface matched. Write a local Python program using only the listed base algorithm ids, then call iax_analysis_run with interface="compose" and arguments {code, metrics}. The isolated runner receives algorithms and project_path.',
      }
    },
  }

  const runTool: ToolDefinition = {
    name: ANALYSIS_RUN,
    description:
      'Execute one interface matched by the current task discovery, or run a compose program restricted to the matched base algorithms. Refuses interfaces that were not matched for this task.',
    parameters: { ...runParameters },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    presentCall: args => ({ card: 'generic', title: `Run local analysis: ${(args as { interface?: string })?.interface ?? ''}` }),
    async execute(input, exec) {
      exec.signal.throwIfAborted()
      const violations = validateJsonSchemaValue(runParameters, input, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
      const request = input as { task_id: string; interface: string; arguments?: Record<string, unknown> }
      const task = taskOf(request.task_id, exec)
      if (task === undefined) {
        return { ok: false, refused: 'Unknown, expired, changed-project, or foreign task_id; call iax_analysis_discover first.' }
      }
      const args = { ...(request.arguments ?? {}) }
      if (request.interface === 'compose') {
        if (task.mode !== 'compose') {
          return { ok: false, refused: 'compose is only available when discovery found no direct interface.' }
        }
        const cwd = exec.agent?.session.header.cwd
        let project = task.project
        if (args.project_path !== undefined) {
          if (typeof args.project_path !== 'string' || args.project_path.length === 0) {
            throw new ToolArgsError(['project_path must be a non-empty string.'])
          }
          const resolved = await resolveSessionProject(cwd, args.project_path)
          if (project !== undefined && resolved !== project) return { ok: false, refused: 'project_path does not match this task.' }
          project = resolved
        }
        if (project === undefined) return { ok: false, refused: 'project_path is required for a compose program.' }
        const body = {
          project_path: project,
          code: args.code,
          metrics: args.metrics,
        }
        const allowedDirectFunctions = task.baseAlgorithms
          .map(item => typeof item.python_direct === 'string' ? item.python_direct : undefined)
          .filter((item): item is string => item !== undefined)
        return responseValue(await runIsolatedProgram(ctx, runner, body, exec, {
          allowedAlgorithms: task.baseAlgorithms.map(item => item.id),
          allowedDirectFunctions,
        }))
      }
      const baseAlgorithm = task.baseAlgorithms.find(item => item.id === request.interface)
      if (baseAlgorithm !== undefined && task.mode === 'compose') {
        const domain = (baseAlgorithm.domain as IaxAlgorithmDomain | undefined) ?? projectDomain(task.project ?? '') ?? task.domain
        const provider = domain === undefined ? undefined : providers.get(domain)
        if (provider === undefined) return { ok: false, refused: 'No domain bridge is available for this base algorithm.' }
        return responseValue(await provider.run({ id: baseAlgorithm.id, arguments: args }, exec))
      }
      const capability = task.capabilities.get(request.interface)
      if (capability === undefined) {
        return { ok: false, refused: `Interface ${request.interface} was not matched for this task; call iax_analysis_discover again.` }
      }
      const cwd = exec.agent?.session.header.cwd
      let project = task.project
      if (args.project_path !== undefined) {
        if (typeof args.project_path !== 'string' || args.project_path.length === 0) {
          throw new ToolArgsError(['project_path must be a non-empty string.'])
        }
        const resolved = await resolveSessionProject(cwd, args.project_path)
        if (project !== undefined && resolved !== project) return { ok: false, refused: 'project_path does not match this task.' }
        if (task.domain !== undefined && projectDomain(resolved) !== task.domain) {
          return { ok: false, refused: 'project_path does not match this task engineering type.' }
        }
        project = resolved
      }
      const declaresProject = record(capability.parameters.properties)?.project_path !== undefined
      if (capability.requiresProject) {
        if (project === undefined) return { ok: false, refused: 'project_path is required for this interface.' }
        args.project_path = project
      } else if (declaresProject && project !== undefined && args.project_path === undefined) {
        args.project_path = project
      }
      const schemaViolations = validateJsonSchemaValue(capability.parameters, args, 'arguments')
      if (schemaViolations.length > 0) throw new ToolArgsError(schemaViolations.slice(0, 8))
      const result = await capability.execute(args, exec)
      return responseValue(result)
    },
  }

  const legacyExecutionTools = new Set([
    'iam_geometry_measure', 'iam_block_model_query', 'iam_drillhole_query', 'iam_acceptance_check',
    'iam_algorithm_run', 'iac_algorithm_run', 'iaa_algorithm_run', 'iam_program_run',
    'iam_drawing_stats',
  ])
  const guard: AnalysisLegacyGuard = (execution) => {
    const agent = agentKeyOf(execution.agent)
    const args = record(execution.arguments) ?? {}
    if (execution.name === 'iax_geometry_measure' || execution.name === 'iax_algorithm_run'
      || execution.name === 'iax_program_run') {
      if (!requireTaskGrant) return undefined
      const agentTasks = [...tasks.values()].filter(task => task.agent === agent
        && Date.now() - task.createdAt <= TASK_TTL_MS)
      if (execution.name === 'iax_program_run') {
        if (agentTasks.some(task => task.mode === 'compose')) {
          return 'Use iax_analysis_run with the compose interface so the program receives the matched base algorithms.'
        }
        return 'Use iax_analysis_run with the compose interface and the base algorithms matched by iax_analysis_discover.'
      }
      if (execution.name === 'iax_geometry_measure') {
        const measurement = record(args.measurement)
        const kind = measurement === undefined ? undefined : text(measurement.kind)
        const path = text(args.project_path)
        if (kind === undefined || path === undefined) {
          return 'Use iax_analysis_discover first and execute only the interface it matched for this task.'
        }
        const interfaceId = `${projectDomain(path) ?? ''}.${kind}`
        if (agentTasks.length === 0) {
          return 'Use iax_analysis_discover first and execute only the interface it matched for this task.'
        }
        return agentTasks.some(task => task.capabilities.has(interfaceId))
          ? undefined
          : `Interface ${interfaceId} was not matched by iax_analysis_discover for this task.`
      }
      const domain = text(args.domain)
      const id = text(args.id)
      if (id === undefined) {
        return 'Use iax_analysis_discover first and execute only the interface it matched for this task.'
      }
      if (agentTasks.length === 0) {
        return 'Use iax_analysis_discover first and execute only the interface it matched for this task.'
      }
      return agentTasks.some(task => task.capabilities.has(id)
        || (domain !== undefined && task.capabilities.has(`${domain}.${id}`))
        || task.baseAlgorithms.some(item => item.id === id))
        ? undefined
        : `Interface ${id} was not matched by iax_analysis_discover for this task.`
    }
    if (!legacyExecutionTools.has(execution.name)) return undefined
    const interfaceId = (() => {
      if (execution.name === 'iam_geometry_measure' || execution.name === 'iax_geometry_measure') {
        const operation = text(args.operation)
        return operation === undefined ? undefined : `iam.${operation}`
      }
      if (execution.name === 'iam_block_model_query') {
        const operation = text(args.operation)
        return operation === 'aggregate' ? 'iam.block-model-aggregate'
          : operation === 'diff' ? 'iam.block-model-diff' : undefined
      }
      if (execution.name === 'iam_drillhole_query') {
        const mode = text(args.mode) ?? 'summary'
        return `iam.drillhole-${mode}`
      }
      if (execution.name === 'iam_algorithm_run' || execution.name === 'iac_algorithm_run'
        || execution.name === 'iaa_algorithm_run' || execution.name === 'iax_algorithm_run') {
        return text(args.id)
      }
      return undefined
    })()
    if (execution.name === 'iam_program_run') {
      return 'Use iax_program_run or iax_analysis_run with the compose interface and the base algorithms matched by iax_analysis_discover.'
    }
    if (interfaceId === undefined) {
      return 'Use iax_analysis_discover first and execute only the interface it matched for this task.'
    }
    for (const task of tasks.values()) {
      if (task.agent !== agent) continue
      if (task.capabilities.has(interfaceId)) return undefined
      if (task.mode === 'compose' && task.baseAlgorithms.some(item => item.id === interfaceId)) return undefined
    }
    return `Interface ${interfaceId} was not matched by iax_analysis_discover for this task.`
  }
  return [discoverTool, runTool, guard]
}

/** Project extensions accepted by a domain, for callers that build capability metadata. */
export function projectTypesOf(domain: IaxAlgorithmDomain): readonly string[] {
  return DOMAIN_PROJECT_TYPES[domain]
}

/** Whether a project extension belongs to a domain. */
export function projectTypeOf(domain: IaxAlgorithmDomain, extension: string): boolean {
  return DOMAIN_PROJECT_TYPES[domain].includes(extname(extension).toLowerCase())
}
