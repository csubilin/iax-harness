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
import type { FrozenFunctionConfig } from './store.js'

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
  let home: string | undefined
  let modelController: ModelControllerLike | undefined
  let agents: AgentLookup | undefined
  let catalogRequest: Promise<ModelCatalog | undefined> | undefined
  const runtime = async (sessionId?: string): Promise<RuntimeStatus> => {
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
    return aiAvailable
      ? { aiAvailable, mode: 'ai', unavailableCapabilities: [] }
      : { aiAvailable, mode: 'offline', unavailableCapabilities: ['skill'],
        aiReason: catalog === undefined ? 'model-catalog-unavailable' : 'no-configured-model' }
  }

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
      workspaceOf: (session) => {
        if (directories === undefined) return session.header?.cwd || undefined
        if (directories.host(session) !== undefined) return undefined
        return directories.get(session) || undefined
      },
      runtime,
    })
    scope.effect(() => webServer.register({
      kind: 'prefix',
      path: FUNCTION_ROUTE,
      auth: 'required',
      handler,
    }))
  })
}
