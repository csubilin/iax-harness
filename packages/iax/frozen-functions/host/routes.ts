/**
 * The HTTP surface the browser half reads: list public + workspace private
 * functions, and run one with the user-supplied arguments. An optional
 * session ID selects a Host-owned workspace. Without one only public functions
 * are visible and runnable.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  deleteFunction,
  FrozenFunctionUnavailableError,
  invokeFunction,
  listFunctions,
  listPublishableWorkflows,
  publishFunction,
  type FrozenFunctionConfig,
} from './store.js'

/** Prefix route the host registers. */
export const FUNCTION_ROUTE = '/iax-functions'

/** The AI capability facts the browser shows next to the functions. */
export interface RuntimeStatus {
  readonly aiAvailable: boolean
  readonly mode: 'ai' | 'offline'
  readonly aiReason?: string
  /** Capabilities that need a large model and are therefore unavailable offline. */
  readonly unavailableCapabilities: readonly string[]
}

export interface WorkspaceSession {
  readonly header?: { readonly cwd?: string }
  /** Derived conversation messages, used to infer parameter defaults from context. */
  deriveMessages?(): readonly unknown[]
}

export interface SessionCwdLookup {
  readonly sessions?: { get(id: string): WorkspaceSession | undefined }
}

export interface SuggestRouteRequest {
  readonly sessionId: string
  readonly workspace: string
  readonly id: string
  readonly draft?: string
  readonly signal: AbortSignal
}

export interface FunctionRouteOptions {
  readonly config: FrozenFunctionConfig
  readonly home: () => string | undefined
  readonly sessions: () => SessionCwdLookup['sessions']
  /**
   * Resolves a Session that is not live in this process from persistence,
   * so a conversation opened from history still names its workspace.
   */
  readonly storedSession?: (sessionId: string) => Promise<WorkspaceSession | undefined>
  readonly workspaceOf?: (session: WorkspaceSession) => string | undefined
  readonly runtime: (sessionId?: string) => Promise<RuntimeStatus>
  /** Infer parameter defaults from the session conversation; absent answers no suggestions. */
  readonly suggest?: (request: SuggestRouteRequest) => Promise<Record<string, unknown>>
}

interface PeerLike {
  readonly principal?: { readonly kind?: string }
}

async function readJson(req: IncomingMessage, limit: number): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    total += buffer.length
    if (total > limit) return null
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch (_notJson) {
    return null
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
  })
  res.end(text)
}

/**
 * Build the prefix handler registered on `ctx.webServer`.
 * @param options - storage configuration, workspace lookup and runtime status.
 * @returns an async handler answering `/list` and `/run`.
 */
export function createFunctionRouteHandler(options: FunctionRouteOptions) {
  const cwd = options.workspaceOf ?? (session => session.header?.cwd || undefined)
  const resolveSession = async (sessionId: string | undefined): Promise<{ readonly known: boolean; readonly workspace?: string }> => {
    if (sessionId === undefined) return { known: true }
    const live = options.sessions()?.get(sessionId)
    if (live !== undefined) {
      const workspace = cwd(live)
      return workspace === undefined ? { known: true } : { known: true, workspace }
    }
    const stored = options.storedSession === undefined ? undefined : await options.storedSession(sessionId)
    if (stored === undefined) return { known: false }
    const workspace = stored.header?.cwd || undefined
    return workspace === undefined ? { known: true } : { known: true, workspace }
  }
  return async (req: IncomingMessage, res: ServerResponse, peer?: PeerLike): Promise<void> => {
    if (peer?.principal?.kind !== 'owner') {
      sendJson(res, 403, { error: 'owner access required' })
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const action = url.pathname.slice(FUNCTION_ROUTE.length)
    if (action === '/list' || action === '/workflows' || action === '/runtime') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: 'GET only' }); return }
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      const session = await resolveSession(sessionId)
      if (!session.known) { sendJson(res, 404, { error: 'no such session' }); return }
      const workspace = session.workspace
      if (action === '/runtime') {
        sendJson(res, 200, sessionId === undefined
          ? { aiAvailable: false, mode: 'offline', unavailableCapabilities: ['skill'] }
          : await options.runtime(sessionId))
        return
      }
      if (action === '/workflows') {
        if (workspace === undefined) { sendJson(res, 400, { error: 'a local session workspace is required' }); return }
        sendJson(res, 200, { workflows: listPublishableWorkflows(workspace) })
        return
      }
      const listed = listFunctions({
        ...(workspace === undefined ? {} : { workspace }),
        config: options.config,
        home: options.home(),
      })
      sendJson(res, 200, listed)
      return
    }
    if (action === '/run' || action === '/publish' || action === '/suggest' || action === '/delete') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return }
      if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
        sendJson(res, 415, { error: 'application/json is required' })
        return
      }
      const body = await readJson(req, 1024 * 1024)
      if (body === null) { sendJson(res, 413, { error: 'the request body is too large or not JSON' }); return }
      const sessionId = body.sessionId
      if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.length === 0)) {
        sendJson(res, 400, { error: '"sessionId", when supplied, must be a non-empty string' })
        return
      }
      const session = await resolveSession(sessionId)
      if (!session.known) {
        sendJson(res, 404, { error: 'no such session' })
        return
      }
      if (body.arguments !== undefined
          && (typeof body.arguments !== 'object' || body.arguments === null || Array.isArray(body.arguments))) {
        sendJson(res, 400, { error: '"arguments" must be an object' })
        return
      }
      const workspace = session.workspace
      // Closing the dialog aborts its fetch; stop the bridge child the same way.
      const controller = new AbortController()
      const onClose = (): void => {
        if ((res as { writableEnded?: boolean }).writableEnded !== true) controller.abort()
      }
      const emitter = res as ServerResponse & {
        on?: (event: string, listener: () => void) => unknown
        off?: (event: string, listener: () => void) => unknown
        removeListener?: (event: string, listener: () => void) => unknown
      }
      emitter.on?.('close', onClose)
      try {
        if (action === '/suggest') {
          const id = body.id
          if (typeof id !== 'string' || id.length === 0) { sendJson(res, 400, { error: '"id" is required' }); return }
          if (body.draft !== undefined && typeof body.draft !== 'string') {
            sendJson(res, 400, { error: '"draft", when supplied, must be a string' })
            return
          }
          if (sessionId === undefined || workspace === undefined || options.suggest === undefined) {
            sendJson(res, 200, { values: {} })
            return
          }
          const status = await options.runtime(sessionId)
          if (!status.aiAvailable) { sendJson(res, 200, { values: {} }); return }
          const values = await options.suggest({
            sessionId,
            workspace,
            id,
            ...(typeof body.draft === 'string' && body.draft !== '' ? { draft: body.draft } : {}),
            signal: controller.signal,
          })
          if (!controller.signal.aborted) sendJson(res, 200, { values })
          return
        }
        if (action === '/publish') {
          if (workspace === undefined) { sendJson(res, 400, { error: 'a local session workspace is required' }); return }
          const { name, scope, preview, replace } = body
          if (typeof name !== 'string' || (scope !== 'private' && scope !== 'public')
              || (preview !== undefined && typeof preview !== 'boolean') || (replace !== undefined && typeof replace !== 'boolean')) {
            sendJson(res, 400, { error: 'provide a capability package name and a private or public scope' })
            return
          }
          const result = await publishFunction({ name, scope, workspace, config: options.config, home: options.home(),
            ...(preview === undefined ? {} : { preview }), ...(replace === undefined ? {} : { replace }), signal: controller.signal })
          if (!controller.signal.aborted) sendJson(res, 200, result)
          return
        }
        if (action === '/delete') {
          const id = body.id
          if (typeof id !== 'string' || id.length === 0) { sendJson(res, 400, { error: '"id" is required' }); return }
          const result = await deleteFunction({
            ...(workspace === undefined ? {} : { workspace }),
            id,
            config: options.config,
            home: options.home(),
            signal: controller.signal,
          })
          if (!controller.signal.aborted) sendJson(res, 200, result)
          return
        }
        const id = body.id
        if (typeof id !== 'string' || id.length === 0) { sendJson(res, 400, { error: '"id" is required' }); return }
        if (sessionId !== undefined && workspace === undefined) {
          sendJson(res, 400, { error: 'this session has no local execution workspace' })
          return
        }
        const result = await invokeFunction({
          ...(workspace === undefined ? {} : { workspace }),
          id,
          ...(body.arguments === undefined ? {} : { arguments: body.arguments as Record<string, unknown> }),
          config: options.config,
          home: options.home(),
          signal: controller.signal,
        })
        if (!controller.signal.aborted) sendJson(res, 200, result)
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof FrozenFunctionUnavailableError) {
          sendJson(res, 503, { error: error.message })
          return
        }
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
      } finally {
        if (emitter.off !== undefined) emitter.off('close', onClose)
        else emitter.removeListener?.('close', onClose)
      }
      return
    }
    sendJson(res, 404, { error: `no such route: ${action}` })
  }
}
