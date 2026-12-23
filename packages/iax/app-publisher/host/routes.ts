/**
 * The browser routes behind the sidebar's "Publish app" dialog:
 * list publishable functions from the public store and every workspace's
 * private store, and publish a selection around a native program.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename } from 'node:path'
import {
  listStoredFunctions,
  PublishRefusalError,
  PublishUnavailableError,
  publish,
  resolvePublicFunctionsRoot,
  resolvePublishSources,
  resolveWorkspaceOutput,
  type AppBase,
  type FunctionSelection,
  type PublishConfig,
} from './publish.js'

/** Prefix route the host registers. */
export const APP_PUBLISHER_ROUTE = '/iax-app-publisher'

export interface PublisherWorkspace {
  readonly path: string
  readonly title?: string
}

export interface PublisherSession {
  readonly header?: { readonly cwd?: string }
}

export interface AppPublisherRouteOptions {
  readonly config: PublishConfig & { readonly workspace?: string }
  readonly home: () => string | undefined
  readonly sessions: () => { get(id: string): PublisherSession | undefined } | undefined
  /**
   * Resolves a Session that is not live in this process from persistence,
   * so a conversation opened from history still names its workspace.
   */
  readonly storedSession?: (sessionId: string) => Promise<PublisherSession | undefined>
  readonly workspaceOf?: (session: PublisherSession) => string | undefined
  /** All known workspaces, so private functions are listed everywhere. */
  readonly workspaces: () => readonly PublisherWorkspace[]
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

function validName(name: string): boolean {
  return name.length > 0 && name.length <= 128 && name === name.trim()
    && name !== '.' && name !== '..' && !name.startsWith('.')
    && !/[:/\\\0\r\n\t]/.test(name)
}

function parseSelections(value: unknown): FunctionSelection[] | string {
  if (!Array.isArray(value)) return '"functions" must be an array'
  const selections: FunctionSelection[] = []
  for (const entry of value) {
    if (typeof entry === 'string') {
      const match = /^(private|public):(.+)$/.exec(entry)
      if (match === null || !validName(match[2] ?? '')) return `"${entry}" is not a function reference`
      selections.push({ scope: match[1] as 'private' | 'public', name: match[2] as string })
      continue
    }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return 'each function selection must be a string or { scope, name, workspace? }'
    }
    const record = entry as Record<string, unknown>
    if ((record.scope !== 'private' && record.scope !== 'public')
        || typeof record.name !== 'string' || !validName(record.name)) {
      return 'each function selection needs a valid scope and name'
    }
    if (record.workspace !== undefined && (typeof record.workspace !== 'string' || record.workspace === '')) {
      return 'a function selection workspace must be a non-empty string'
    }
    selections.push({
      scope: record.scope,
      name: record.name,
      ...(typeof record.workspace === 'string' ? { workspace: record.workspace } : {}),
    })
  }
  return selections
}

/**
 * Build the prefix handler registered on `ctx.webServer`.
 * @param options - storage configuration, session workspace lookup and known workspaces.
 * @returns an async handler answering `/functions` and `/publish`.
 */
export function createAppPublisherRouteHandler(options: AppPublisherRouteOptions) {
  const cwd = options.workspaceOf ?? (session => session.header?.cwd || undefined)
  const resolveSession = async (sessionId: string): Promise<{ readonly known: boolean; readonly workspace?: string }> => {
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
  const workspaceEntries = (sessionWorkspace: string | undefined): PublisherWorkspace[] => {
    const entries = new Map<string, PublisherWorkspace>()
    for (const item of options.workspaces()) entries.set(item.path, item)
    if (sessionWorkspace !== undefined && !entries.has(sessionWorkspace)) {
      entries.set(sessionWorkspace, { path: sessionWorkspace, title: basename(sessionWorkspace) })
    }
    return [...entries.values()]
  }
  return async (req: IncomingMessage, res: ServerResponse, peer?: PeerLike): Promise<void> => {
    if (peer?.principal?.kind !== 'owner') {
      sendJson(res, 403, { error: 'owner access required' })
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const action = url.pathname.slice(APP_PUBLISHER_ROUTE.length)
    if (action === '/functions') {
      if (req.method !== 'GET') { sendJson(res, 405, { error: 'GET only' }); return }
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      const session = sessionId === undefined ? { known: true } : await resolveSession(sessionId)
      if (!session.known) { sendJson(res, 404, { error: 'no such session' }); return }
      const sessionWorkspace = session.workspace
      const warnings: string[] = []
      const publicRoot = resolvePublicFunctionsRoot(options.config, options.home())
      const workspaces = workspaceEntries(sessionWorkspace)
      const functions = listStoredFunctions({
        publicRoot,
        workspaces: workspaces.map(item => item.path),
        warnings,
      })
      const titles = new Map(workspaces.map(item => [item.path, item.title ?? basename(item.path)]))
      sendJson(res, 200, {
        functions: functions.map(item => ({
          ...item,
          ...(item.workspace === undefined ? {} : { workspaceTitle: titles.get(item.workspace) ?? basename(item.workspace) }),
        })),
        warnings,
      })
      return
    }
    if (action === '/publish') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return }
      if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
        sendJson(res, 415, { error: 'application/json is required' })
        return
      }
      const body = await readJson(req, 1024 * 1024)
      if (body === null) { sendJson(res, 413, { error: 'the request body is too large or not JSON' }); return }
      const sessionId = body.sessionId
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        sendJson(res, 400, { error: '"sessionId" is required' })
        return
      }
      const session = await resolveSession(sessionId)
      if (!session.known) { sendJson(res, 404, { error: 'no such session' }); return }
      const workspace = session.workspace
      if (workspace === undefined) { sendJson(res, 400, { error: 'a local session workspace is required' }); return }
      const base = body.base
      if (base !== 'drawing' && base !== 'mining' && base !== 'architecture' && base !== 'civil') {
        sendJson(res, 400, { error: '"base" must be mining, architecture, civil or drawing' })
        return
      }
      const out = body.out
      if (typeof out !== 'string' || out.trim() === '') {
        sendJson(res, 400, { error: '"out" must be a non-empty path' })
        return
      }
      if (body.title !== undefined && typeof body.title !== 'string') {
        sendJson(res, 400, { error: '"title" must be a string' })
        return
      }
      if (body.force !== undefined && typeof body.force !== 'boolean') {
        sendJson(res, 400, { error: '"force" must be a boolean' })
        return
      }
      const selections = parseSelections(body.functions ?? [])
      if (typeof selections === 'string') { sendJson(res, 400, { error: selections }); return }
      const builtins = body.builtins ?? []
      if (!Array.isArray(builtins) || builtins.some(item => typeof item !== 'string' || item.trim() === '')) {
        sendJson(res, 400, { error: '"builtins" must be an array of ids' })
        return
      }
      if (selections.length === 0 && builtins.length === 0) {
        sendJson(res, 400, { error: 'select at least one function' })
        return
      }
      try {
        const sources = resolvePublishSources(process.env, options.config, options.home())
        const workspaces = workspaceEntries(workspace).map(item => item.path)
        const result = publish({
          ...sources,
          base: base as AppBase,
          workspace,
          workspaces,
          functions: selections,
          builtins: builtins as string[],
          outputDirectory: resolveWorkspaceOutput(workspace, out),
          ...(typeof body.title === 'string' && body.title.trim() !== '' ? { title: body.title.trim() } : {}),
          ...(typeof body.tab === 'string' && body.tab.trim() !== '' ? { tabLabel: body.tab } : {}),
          ...(typeof body.group === 'string' && body.group.trim() !== '' ? { groupLabel: body.group } : {}),
          force: body.force === true,
        })
        sendJson(res, 200, {
          ok: true,
          output: result.installerPath ?? result.outputDirectory,
          functions: result.functions.map(item => item.name),
          builtins: result.builtins ?? [],
          ...(result.configPath === undefined ? {} : { config: result.configPath }),
          ...(result.installerPath === undefined ? {} : { installer: result.installerPath }),
          ...(result.zipPath === undefined ? {} : { zip: result.zipPath }),
        })
      }
      catch (error) {
        if (error instanceof PublishRefusalError) {
          sendJson(res, 200, { ok: false, refused: error.message })
          return
        }
        if (error instanceof PublishUnavailableError) {
          sendJson(res, 503, { ok: false, refused: error.message })
          return
        }
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    sendJson(res, 404, { error: `no such route: ${action}` })
  }
}
