import type { Context } from '@deepseek-ai/cordis'
import {
  algorithmDescribeTool,
  algorithmRunTool,
  acceptanceCheckTool,
  algorithmSearchTool,
  blockModelQueryTool,
  createGeometryJobRunner,
  createProjectJobRunner,
  drillholeQueryTool,
  geometryJobTool,
  geometryMeasureTool,
  GEOMETRY_JOB_OPERATIONS,
  isGeometryJobOperation,
  mineDescribeTool,
  projectJobTool,
  PROJECT_OPERATIONS,
  projectQueryTool,
  resultQueryTool,
  sharedMiningAlgorithms,
  type BridgePluginConfig,
  type RawToolDefinition,
} from './tools.js'
import { installWorkspaceProbe } from './workspace.js'

/**
 * The id this plugin is known by.
 *
 * It must equal this package's patch-row `id` and be distinct from every other
 * bundle's: a duplicate makes the composed tree describe one plugin twice, which
 * is a defect the two view packages shipped with for a while.
 */
export const name = 'iam-algorithm-bridge'

/**
 * The hard gate: without a tools registry there is nothing to register into.
 *
 * Nothing else is injected. This plugin needs no browser, no session store and
 * no job registry; the execution tools that do need a program runner live in
 * `@deepseek-ai/iam-algorithm-runtime`, so a profile can mount discovery
 * without mounting code execution.
 */
export const inject = ['tools']

/**
 * No `Config` schema, and that is a limitation being lived with rather than a
 * choice: a Schemastery schema would mean importing `@deepseek-ai/schemastery`,
 * and this half cannot import any `@deepseek-ai/*` value at runtime.  Cordis
 * passes the row's `config:` through unvalidated when no schema is declared, so
 * the fields below are read with fallbacks and a wrong type is a TypeScript
 * error at the call site instead of a load-time rejection.
 */
export function apply(ctx: Context, config: BridgePluginConfig = {}): void {
  const currentWorkspace = installWorkspaceProbe(ctx)
  // Views publishes this marker in protected profiles; algorithm tools then
  // return compact, bounded catalog and result digests.
  const protectedModel = (): boolean => typeof ctx.get === 'function' && ctx.get('iaxModelProtection') !== undefined
  const runGeometry = createGeometryJobRunner(config, currentWorkspace, protectedModel)
  const runProject = createProjectJobRunner(config, currentWorkspace, protectedModel)
  // Views publishes the model data policy in every IAX profile; result tools
  // then return only the bounded model corpus instead of the raw payload.
  const corpusFirst = (): boolean => typeof ctx.get === 'function' && ctx.get('modelDataPolicy') !== undefined
  const resolveMineFile = async (sessionId: string, path: string): Promise<string> => {
    const policy = ctx.get('modelDataPolicy') as {
      resolveFile?(sessionId: string, path: string, extensions: readonly string[]): Promise<string>
    } | undefined
    if (policy?.resolveFile === undefined) throw new Error('The IAX workspace file policy is unavailable.')
    return policy.resolveFile(sessionId, path, ['.iam', '.iamh'])
  }
  const legacy = config.legacyTools !== false
  const definitions: RawToolDefinition[] = [
    ...legacy ? [
      algorithmSearchTool(config, currentWorkspace, protectedModel),
      algorithmDescribeTool(config, currentWorkspace, protectedModel),
      algorithmRunTool(config, currentWorkspace, protectedModel, corpusFirst),
      geometryMeasureTool(config, currentWorkspace, corpusFirst, resolveMineFile),
      blockModelQueryTool(config, currentWorkspace, corpusFirst, resolveMineFile),
      drillholeQueryTool(config, currentWorkspace, corpusFirst, resolveMineFile),
    ] : [],
    mineDescribeTool(config, currentWorkspace, corpusFirst, protectedModel, resolveMineFile),
    projectQueryTool(config, currentWorkspace, corpusFirst, resolveMineFile),
    acceptanceCheckTool(config, currentWorkspace, corpusFirst, resolveMineFile),
    resultQueryTool(config, currentWorkspace),
    geometryJobTool(runGeometry),
    projectJobTool(runProject),
  ]
  for (const definition of definitions) {
    ctx.tools.register(definition)
  }
  ctx.inject?.(['iaxAlgorithms'], (scope) => {
    scope.effect(() => scope.iaxAlgorithms.register('iam', sharedMiningAlgorithms(config)))
  })
  ctx.inject?.(['commands'], (scope) => {
    const { commands } = scope as {
      commands?: {
        register(command: {
          name: string
          description: string
          input: { hint: string }
          handler(invocation: { agent: unknown; rawInput: string; signal: AbortSignal }): Promise<{ kind: 'success' | 'error'; text: string }>
        }): () => void
      }
    }
    if (commands === undefined) return
    scope.effect(() => commands.register({
      name: 'iax-project',
      description: 'Run an authorized local project query without calling a model',
      input: { hint: `<${PROJECT_OPERATIONS.join(' | ')}> [JSON arguments]` },
      async handler({ agent, rawInput, signal }) {
        const match = rawInput.trim().match(/^(\S+)(?:\s+([\s\S]*))?$/)
        if (!match || !(PROJECT_OPERATIONS as readonly string[]).includes(match[1]))
          return { kind: 'error', text: `Choose one operation for /iax-project (${PROJECT_OPERATIONS.join(', ')}).` }
        let request: Record<string, unknown> = { operation: match[1] }
        if (match[2] !== undefined && match[2].trim() !== '') {
          let extra: unknown
          try {
            extra = JSON.parse(match[2])
          } catch {
            return { kind: 'error', text: 'Provide the project query arguments as one JSON object.' }
          }
          if (extra === null || typeof extra !== 'object' || Array.isArray(extra))
            return { kind: 'error', text: 'Provide the project query arguments as one JSON object.' }
          request = { ...(extra as Record<string, unknown>), operation: match[1] }
        }
        const result = await runProject(request, { agent, signal })
        if (typeof result.run_id !== 'string')
          return { kind: 'error', text: `The local project query returned ${String(result.status)}.` }
        const kind = result.status === 'complete' || result.status === 'partial' ? 'success' : 'error'
        return { kind, text: `${result.status}. Open .iax/project-results/${result.run_id}/report.json in the workspace.` }
      },
    }))
    scope.effect(() => commands.register({
      name: 'iax-geometry',
      description: 'Run a local geometry job without calling a model',
      input: { hint: `<${GEOMETRY_JOB_OPERATIONS.join(' | ')}>` },
      async handler({ agent, rawInput, signal }) {
        const operation = rawInput.trim()
        if (!isGeometryJobOperation(operation))
          return { kind: 'error', text: `Choose one operation for /iax-geometry (${GEOMETRY_JOB_OPERATIONS.join(', ')}).` }
        const result = await runGeometry(operation, { agent, signal })
        if (result.run_id === undefined)
          return { kind: 'error', text: 'The local geometry runner or workspace is unavailable.' }
        const kind = result.status === 'complete' || result.status === 'findings' || result.status === 'partial'
          ? 'success' : 'error'
        return { kind, text: `${result.status}. Open .iax/geometry-results/${result.run_id}/report.json in the workspace.` }
      },
    }))
  })
}
