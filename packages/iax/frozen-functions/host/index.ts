import type { Context } from '@deepseek-ai/cordis'
import {
  createFunctionRouteHandler,
  FUNCTION_ROUTE,
  type RuntimeStatus,
  type SessionCwdLookup,
  type WorkspaceSession,
} from './routes.js'
import {
  functionListTool,
  functionPublishTool,
  functionRunTool,
} from './tools.js'
import { suggestFunctionValues, type FrozenFunctionConfig, type SuggestionLlm } from './store.js'

/** The id this plugin is known by; it must equal its package and patch row. */
export const name = 'iax-frozen-functions'

/** The hard gate: without a tools registry there is nothing to register into. */
export const inject = ['tools']

interface WorkingDirectoryService {
  get(session: WorkspaceSession): string
  host(session: WorkspaceSession): unknown
  ensure(agent: unknown, signal?: AbortSignal): Promise<string>
}

interface WebServerLike {
  register(route: unknown): () => void
}

interface StoredSessionSnapshot {
  readonly header: { readonly cwd?: string }
}

interface SessionPersistenceLike {
  stat(id: string): Promise<StoredSessionSnapshot | undefined>
}

interface SessionProjectionsLike {
  getProjectionsFromCache(
    header: StoredSessionSnapshot['header'],
    keys: readonly string[],
  ): { readonly values?: { readonly workingDirectory?: unknown } } | undefined
}

interface ProfileContextLike {
  readonly home?: string
}

interface ModelControllerLike {
  catalog(): Promise<ModelCatalog>
}

interface ModelRoute {
  readonly provider: string
  readonly model: string
}

interface ModelCatalog {
  readonly default: ModelRoute
  readonly groups: readonly { readonly id: string; readonly models: readonly { readonly id: string }[] }[]
}

interface AgentLookup {
  get(id: string): { model: { current(): ModelRoute | undefined } } | undefined
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => { resolve(undefined) }, milliseconds)
      ;(timer as { unref?: () => void }).unref?.()
    }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
}

/**
 * Register the frozen-function tools, the `/iax-functions` browser routes and
 * the shared runtime status the dock uses to explain offline execution.
 * @param ctx - the plugin scope.
 * @param config - optional deployment configuration (python, bridge, publicRoot, workspace).
 */
export function apply(ctx: Context, config: FrozenFunctionConfig = {}): void {
  let directories: WorkingDirectoryService | undefined
  let sessions: SessionCwdLookup['sessions']
  let persistence: SessionPersistenceLike | undefined
  let projections: SessionProjectionsLike | undefined
  let home: string | undefined
  let modelController: ModelControllerLike | undefined
  let agents: AgentLookup | undefined
  let llm: SuggestionLlm | undefined
  let catalogRequest: Promise<ModelCatalog | undefined> | undefined
  const resolveRuntime = async (sessionId?: string): Promise<{ status: RuntimeStatus; route?: ModelRoute }> => {
    if (config.allowModelAssistance === false) {
      return { status: { aiAvailable: false, mode: 'offline', unavailableCapabilities: ['skill'], aiReason: 'model-assistance-disabled' } }
    }
    const controller = modelController
    let catalog: ModelCatalog | undefined
    if (controller !== undefined) {
      const task = catalogRequest ?? withTimeout(Promise.resolve().then(() => controller.catalog()), 2000)
      catalogRequest = task
      try {
        catalog = await task
      } catch (_catalogFailure) {
        catalog = undefined
      } finally {
        if (catalogRequest === task) catalogRequest = undefined
      }
    }
    const selected = sessionId === undefined ? undefined : agents?.get(sessionId)?.model.current()
    const route = selected ?? catalog?.default
    const aiAvailable = controller === modelController && route !== undefined
      && catalog?.groups.some(group => group.id === route.provider && group.models.some(model => model.id === route.model)) === true
    return aiAvailable && route !== undefined
      ? { status: { aiAvailable, mode: 'ai', unavailableCapabilities: [] }, route }
      : { status: { aiAvailable, mode: 'offline', unavailableCapabilities: ['skill'],
        aiReason: catalog === undefined ? 'model-catalog-unavailable' : 'no-configured-model' } }
  }
  const runtime = async (sessionId?: string): Promise<RuntimeStatus> => (await resolveRuntime(sessionId)).status

  ctx.inject?.(['workingDirectory'], (scope) => {
    directories = (scope as { workingDirectory?: WorkingDirectoryService }).workingDirectory
    return () => { directories = undefined }
  })

  ctx.inject?.(['sessions'], (scope) => {
    const value: object | undefined = scope.sessions
    if (value !== undefined && 'get' in value && typeof value.get === 'function') {
      sessions = { get: id => (value as NonNullable<SessionCwdLookup['sessions']>).get(id) }
    }
    return () => { sessions = undefined }
  })

  ctx.inject?.(['sessionPersistence'], (scope) => {
    persistence = (scope as { sessionPersistence?: SessionPersistenceLike }).sessionPersistence
    return () => { persistence = undefined }
  })

  ctx.inject?.(['sessionProjections'], (scope) => {
    projections = (scope as { sessionProjections?: SessionProjectionsLike }).sessionProjections
    return () => { projections = undefined }
  })

  ctx.inject?.(['profileContext'], (scope) => {
    home = (scope as { profileContext?: ProfileContextLike }).profileContext?.home
    return () => { home = undefined }
  })

  ctx.inject?.(['modelController'], (scope) => {
    modelController = (scope as { modelController?: ModelControllerLike }).modelController
    return () => {
      modelController = undefined
      catalogRequest = undefined
    }
  })

  ctx.inject?.(['agents'], (scope) => {
    agents = (scope as { agents?: AgentLookup }).agents
    return () => { agents = undefined }
  })

  ctx.inject?.(['llm'], (scope) => {
    llm = (scope as { llm?: SuggestionLlm }).llm
    return () => { llm = undefined }
  })

  const currentWorkspace = async (exec: { agent?: unknown; signal: AbortSignal }) => {
    if (directories === undefined || exec.agent === undefined) return undefined
    return directories.ensure(exec.agent, exec.signal)
  }

  const definitions = [
    functionPublishTool(config, currentWorkspace, () => home),
    functionListTool(config, currentWorkspace, () => home, runtime),
    functionRunTool(config, currentWorkspace, () => home),
  ]
  for (const definition of definitions) {
    ctx.effect(() => ctx.tools.register(definition))
  }

  ctx.inject?.(['webServer'], (scope) => {
    const webServer = (scope as { webServer?: WebServerLike }).webServer
    if (webServer === undefined) return undefined
    const handler = createFunctionRouteHandler({
      config,
      home: () => home,
      sessions: () => sessions,
      storedSession: async (sessionId) => {
        const stored = await persistence?.stat(sessionId)
        if (stored === undefined) return undefined
        const projected = projections?.getProjectionsFromCache(stored.header, ['workingDirectory'])?.values?.workingDirectory
        const cwd = typeof projected === 'string' && projected !== '' ? projected : stored.header.cwd
        return cwd === undefined ? { header: {} } : { header: { cwd } }
      },
      workspaceOf: (session) => {
        if (directories === undefined) return session.header?.cwd || undefined
        if (directories.host(session) !== undefined) return undefined
        return directories.get(session) || undefined
      },
      runtime,
      suggest: async (request) => {
        if (llm === undefined) return {}
        const resolved = await resolveRuntime(request.sessionId)
        if (!resolved.status.aiAvailable || resolved.route === undefined) return {}
        const session = sessions?.get(request.sessionId)
        return suggestFunctionValues({
          id: request.id,
          workspace: request.workspace,
          config,
          ...(home === undefined ? {} : { home }),
          provider: resolved.route.provider,
          model: resolved.route.model,
          sessionId: request.sessionId,
          llm,
          messages: session?.deriveMessages?.() ?? [],
          ...(request.draft === undefined ? {} : { draft: request.draft }),
          signal: request.signal,
        })
      },
    })
    scope.effect(() => webServer.register({
      kind: 'prefix',
      path: FUNCTION_ROUTE,
      auth: 'required',
      handler,
    }))
  })
}
