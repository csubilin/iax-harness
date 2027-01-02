import type { Context } from '@deepseek-ai/cordis'
import {
  createAppPublisherRouteHandler,
  APP_PUBLISHER_ROUTE,
  type PublisherSession,
  type PublisherWorkspace,
} from './routes.js'
import { appPublishTool, type AppPublisherConfig, type RawToolDefinition } from './tools.js'

/** The id this plugin is known by; it must equal its package and patch row. */
export const name = 'iax-app-publisher'

/** The hard gate: without a tools registry there is nothing to register into. */
export const inject = ['tools']

/**
 * The `ctx.workingDirectory` service, as much of it as this plugin uses.
 *
 * Structural, because a host half cannot import any `@deepseek-ai/*` value: the
 * type is erased by the transpile but the import would still fail to resolve in
 * a profile whose node_modules holds only the linked plugins.
 */
interface WorkingDirectoryService {
  get(session: PublisherSession): string
  host(session: PublisherSession): unknown
  ensure(agent: unknown, signal?: AbortSignal): Promise<string>
}

interface WebServerLike {
  register(route: unknown): () => void
}

interface ProfileContextLike {
  readonly home?: string
}

interface SessionLookup {
  get(id: string): PublisherSession | undefined
}

interface WorkspaceRegistryLike {
  list(): readonly PublisherWorkspace[]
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

/**
 * No `Config` schema: Cordis passes the row's `config:` through unvalidated when
 * none is declared, and this half cannot import `@deepseek-ai/schemastery`.
 * Fields are read with fallbacks in `tools.ts` and `publish.ts`.
 */
export function apply(ctx: Context, config: AppPublisherConfig = {}): void {
  // A SEAM AND NOT A GATE: naming workingDirectory in the static inject would
  // stop the plugin loading in compositions that mount no session directories,
  // including the headless/acp profiles where publishing is equally useful.
  let directories: WorkingDirectoryService | undefined
  ctx.inject?.(['workingDirectory'], (scope) => {
    directories = (scope as { workingDirectory?: WorkingDirectoryService }).workingDirectory
    return () => {
      directories = undefined
    }
  })

  let sessions: SessionLookup | undefined
  ctx.inject?.(['sessions'], (scope) => {
    const value: object | undefined = scope.sessions
    if (value !== undefined && 'get' in value && typeof value.get === 'function') {
      sessions = { get: id => (value as SessionLookup).get(id) }
    }
    return () => { sessions = undefined }
  })

  let persistence: SessionPersistenceLike | undefined
  ctx.inject?.(['sessionPersistence'], (scope) => {
    persistence = (scope as { sessionPersistence?: SessionPersistenceLike }).sessionPersistence
    return () => { persistence = undefined }
  })

  let projections: SessionProjectionsLike | undefined
  ctx.inject?.(['sessionProjections'], (scope) => {
    projections = (scope as { sessionProjections?: SessionProjectionsLike }).sessionProjections
    return () => { projections = undefined }
  })

  let home: string | undefined
  ctx.inject?.(['profileContext'], (scope) => {
    home = (scope as { profileContext?: ProfileContextLike }).profileContext?.home
    return () => { home = undefined }
  })

  let registry: WorkspaceRegistryLike | undefined
  ctx.inject?.(['workspaceRegistry'], (scope) => {
    const value = (scope as { workspaceRegistry?: WorkspaceRegistryLike }).workspaceRegistry
    if (value !== undefined && typeof value.list === 'function') registry = value
    return () => { registry = undefined }
  })

  const currentWorkspace = async (exec: { agent?: unknown; signal: AbortSignal }) => {
    if (directories === undefined || exec.agent === undefined) return undefined
    return directories.ensure(exec.agent, exec.signal)
  }

  const definitions: RawToolDefinition[] = [appPublishTool(config, currentWorkspace, () => home)]
  for (const definition of definitions) {
    ctx.tools.register(definition)
  }

  ctx.inject?.(['webServer'], (scope) => {
    const webServer = (scope as { webServer?: WebServerLike }).webServer
    if (webServer === undefined) return undefined
    const handler = createAppPublisherRouteHandler({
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
      workspaces: () => (registry?.list() ?? [])
        .filter(item => typeof item.path === 'string' && item.path !== ''),
    })
    scope.effect(() => webServer.register({
      kind: 'prefix',
      path: APP_PUBLISHER_ROUTE,
      auth: 'required',
      handler,
    }))
  })
}
