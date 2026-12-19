import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { useSyncExternalStore } from 'react'
import { FrozenFunctionDialog, type FrozenFunctionDialogProps } from './Dialog'
import { FrozenFunctionDock, type FrozenFunctionDockProps } from './Dock'
import { FrozenFunctionPublisher } from './Publisher'
import { en, NAMESPACE, zh } from './locales'

/** Services the dock needs: the slot registry and the locale dictionaries. */
export const inject = ['slots', 'locale']

/**
 * Register the frozen-function dock above the composer in every session and on
 * the New Session hero. Each session scope supplies its own session standard
 * props, so the dock reads the current workspace from the session list.
 * @param ctx - client plugin context.
 */
export function apply(ctx: Context): void {
  type RunRequest = Omit<FrozenFunctionDialogProps, 't' | 'onClose'>
  type Dialog = { kind: 'run'; request: RunRequest } | { kind: 'publish'; sessionId: string }
  const dialog = createSnapshotStore<Dialog | null>(null)
  const revision = createSnapshotStore(0)
  const close = () => { dialog.set(null) }
  const refresh = () => { revision.set(revision.getSnapshot() + 1) }
  const openRun = (request: RunRequest) => { dialog.set({ kind: 'run', request }) }
  const openPublisher = (sessionId: string) => { dialog.set({ kind: 'publish', sessionId }) }
  function Launchers(props: Omit<FrozenFunctionDockProps, 'revision' | 'openRun' | 'openPublisher'>) {
    const version = useSyncExternalStore(revision.subscribe, revision.getSnapshot)
    return <FrozenFunctionDock {...props} revision={version} openRun={openRun} openPublisher={openPublisher} />
  }
  function FunctionDialogs({ t }: PropsLocale<'iaxFrozenFunctions'>) {
    const selected = useSyncExternalStore(dialog.subscribe, dialog.getSnapshot)
    if (selected === null) return null
    if (selected.kind === 'run') return <FrozenFunctionDialog {...selected.request} t={t} onClose={close} />
    return <FrozenFunctionPublisher sessionId={selected.sessionId} t={t} onClose={close} onPublished={refresh} />
  }
  ctx.effect(() => ctx.locale.register(NAMESPACE, { zh, en }))
  ctx.slots.inject('conversation.composer.launchers', () => ctx.slots.register({
    name: 'conversation.composer.launchers',
    id: 'iax-frozen-functions',
    order: 30,
    locale: NAMESPACE,
  }, Launchers))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'iax-frozen-function-dialogs', locale: NAMESPACE,
  }, FunctionDialogs))
}
