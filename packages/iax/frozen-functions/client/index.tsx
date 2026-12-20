import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { useEffect, useSyncExternalStore } from 'react'
import { FrozenFunctionDialog, type FrozenFunctionRunRequest } from './Dialog'
import { FrozenFunctionAppPublisher } from './AppPublisher'
import {
  FrozenFunctionDock, type FrozenFunctionDockProps, type UseSessionsHook, type UseWorkspacesHook,
} from './Dock'
import { FrozenFunctionPublisher } from './Publisher'
import { FrozenFunctionResultNoticeView } from './ResultNotice'
import { en, NAMESPACE, zh } from './locales'
import type { AssistantDraftActions, FrozenFunctionResultNotice, Translate } from './types'

/** Services the dock needs: the slot registry and the locale dictionaries. */
export const inject = ['slots', 'locale']

interface StoredResultNotice {
  readonly sessionId?: string
  readonly notice: FrozenFunctionResultNotice
}

interface SidebarRightLike {
  openResource?(address: string): void
}

interface RemoteLike {
  readonly desktopFiles?: {
    open?(request: { readonly path: string }): Promise<unknown>
  }
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/** Session file resource address, encoding each path segment like the workspace-path helper. */
function sessionFileAddress(sessionId: string, path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  return `dsh-resource://file/session/${encodeSegment(sessionId)}/${normalized.split('/').map(encodeSegment).join('/')}`
}

interface InputSnapshotLike {
  readonly draft?: unknown
}

interface InputShellLike {
  readonly state?: { getSnapshot?(): InputSnapshotLike }
  readonly actions?: unknown
}

interface ConversationLike {
  readonly input?: { for?(scope: unknown): InputShellLike | undefined }
}

interface SessionsLike {
  scope?(sessionId: string): unknown
}

function draftActions(value: unknown): AssistantDraftActions | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Partial<Record<keyof AssistantDraftActions, unknown>>
  return typeof candidate.captureInsertion === 'function' && typeof candidate.insertText === 'function'
    ? candidate as AssistantDraftActions
    : undefined
}

type ResultLauncherProps = PropsRuntime<'conversation.composer.launchers'> & PropsLocale<'iaxFrozenFunctions'>

type SidebarSectionProps = {
  readonly wide: boolean
  readonly t: Translate
  readonly useSessions?: UseSessionsHook
  readonly useWorkspaces?: UseWorkspacesHook
}

/**
 * Register the frozen-function list in the left sidebar, the result notice
 * above the composer, and the dialog overlay.
 * @param ctx - client plugin context.
 */
export function apply(ctx: Context): void {
  type Dialog =
    | { kind: 'run'; request: FrozenFunctionRunRequest }
    | { kind: 'publish'; sessionId: string }
    | { kind: 'app-publish'; sessionId: string }
  const dialog = createSnapshotStore<Dialog | null>(null)
  const revision = createSnapshotStore(0)
  const resultNotice = createSnapshotStore<StoredResultNotice | null>(null)
  const close = () => { dialog.set(null) }
  const refresh = () => { revision.set(revision.getSnapshot() + 1) }
  const openRun = (request: FrozenFunctionRunRequest) => {
    resultNotice.set(null)
    dialog.set({ kind: 'run', request })
  }
  const openPublisher = (sessionId: string) => { dialog.set({ kind: 'publish', sessionId }) }
  const openAppPublisher = (sessionId: string) => { dialog.set({ kind: 'app-publish', sessionId }) }
  const openResultFile = (sessionId: string | undefined, path: string): void => {
    const lookup = ctx as { get?: (name: string) => unknown }
    const sidebar = lookup.get?.('sidebarRight') as SidebarRightLike | undefined
    if (sessionId !== undefined && typeof sidebar?.openResource === 'function') {
      sidebar.openResource(sessionFileAddress(sessionId, path))
      return
    }
    const remote = lookup.get?.('remote') as RemoteLike | undefined
    const desktopFiles = remote?.desktopFiles
    const open = desktopFiles?.open
    if (desktopFiles !== undefined && open !== undefined) {
      void Promise.resolve(open.call(desktopFiles, { path })).catch(() => undefined)
    }
  }
  const pickDirectory = async (): Promise<string | null> => {
    const desktop = (globalThis as typeof globalThis & {
      __DSH_DIRECTORY_PICKER__?: { pick?: () => Promise<string | null> }
    }).__DSH_DIRECTORY_PICKER__
    if (typeof desktop?.pick === 'function') return await desktop.pick()
    const navigation = (ctx as { get?: (name: string) => unknown }).get?.('uiWorkspace') as
      { pickDirectory?: () => Promise<string | null> } | undefined
    if (typeof navigation?.pickDirectory === 'function') return await navigation.pickDirectory()
    return null
  }
  const composerContext = (sessionId: string): { readonly draft: string; readonly inputActions?: AssistantDraftActions } => {
    const lookup = ctx as { get?: (name: string) => unknown }
    const conversation = lookup.get?.('conversation') as ConversationLike | undefined
    const sessions = lookup.get?.('sessions') as SessionsLike | undefined
    const scope = sessions?.scope?.(sessionId)
    // shortcut: SessionInputShell declares only SessionInput; read its runtime state/actions
    // defensively and launch without composer context when absent.
    const shell = scope === undefined ? undefined : conversation?.input?.for?.(scope)
    const snapshot = shell?.state?.getSnapshot?.()
    const draft = typeof snapshot?.draft === 'string' ? snapshot.draft : ''
    const inputActions = draftActions(shell?.actions)
    return { draft, ...(inputActions === undefined ? {} : { inputActions }) }
  }
  function ResultLauncher(props: ResultLauncherProps) {
    const stored = useSyncExternalStore(resultNotice.subscribe, resultNotice.getSnapshot)
    useEffect(() => {
      if (stored !== null && stored.sessionId !== props.sessionId) resultNotice.set(null)
    }, [stored, props.sessionId])
    const visible = stored !== null && stored.sessionId === props.sessionId ? stored.notice : null
    if (visible === null) return null
    return (
      <FrozenFunctionResultNoticeView
        notice={visible}
        t={props.t}
        onDismiss={() => { resultNotice.set(null) }}
        onOpenFile={(file) => { openResultFile(props.sessionId, file.path) }}
      />
    )
  }
  function SidebarSectionBody(props: Required<SidebarSectionProps>) {
    const version = useSyncExternalStore(revision.subscribe, revision.getSnapshot)
    const dockProps: FrozenFunctionDockProps = {
      wide: props.wide,
      t: props.t,
      revision: version,
      openRun,
      openPublisher,
      openAppPublisher,
      composerOf: composerContext,
      useSessions: props.useSessions,
      useWorkspaces: props.useWorkspaces,
    }
    return <FrozenFunctionDock {...dockProps} />
  }
  function SidebarSection(props: SidebarSectionProps) {
    if (props.useSessions === undefined || props.useWorkspaces === undefined) return null
    return <SidebarSectionBody {...props} useSessions={props.useSessions} useWorkspaces={props.useWorkspaces} />
  }
  function FunctionDialogs({ t }: PropsLocale<'iaxFrozenFunctions'>) {
    const selected = useSyncExternalStore(dialog.subscribe, dialog.getSnapshot)
    if (selected === null) return null
    if (selected.kind === 'run') {
      const { sessionId } = selected.request
      return (
        <FrozenFunctionDialog
          key={selected.request.item.id}
          {...selected.request}
          pickDirectory={pickDirectory}
          t={t}
          onClose={close}
          onCompleted={(notice) => {
            resultNotice.set({ ...(sessionId === undefined ? {} : { sessionId }), notice })
          }}
        />
      )
    }
    if (selected.kind === 'app-publish') {
      return <FrozenFunctionAppPublisher sessionId={selected.sessionId} t={t} onClose={close} />
    }
    return <FrozenFunctionPublisher sessionId={selected.sessionId} t={t} onClose={close} onPublished={refresh} />
  }
  ctx.effect(() => ctx.locale.register(NAMESPACE, { zh, en }))
  ctx.slots.inject('conversation.composer.launchers', () => ctx.slots.register({
    name: 'conversation.composer.launchers',
    id: 'iax-frozen-function-result',
    order: 30,
    locale: NAMESPACE,
  }, ResultLauncher))
  ctx.slots.inject('sidebar.sections', () => ctx.slots.register({
    name: 'sidebar.sections',
    id: 'iax-frozen-functions',
    order: 10,
    locale: NAMESPACE,
  }, SidebarSection))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'iax-frozen-function-dialogs', locale: NAMESPACE,
  }, FunctionDialogs))
}
