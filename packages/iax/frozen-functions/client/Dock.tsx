import { useEffect, useState, type CSSProperties, type ReactElement } from 'react'
import { Button, IconTrashOutlineRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { FrozenFunctionRunRequest } from './Dialog'
import type { AssistantDraftActions, FrozenFunctionItem, FrozenFunctionListResponse, Translate } from './types'

/** The browser route that lists functions; relative so a subpath deployment works. */
export const LIST_ROUTE = 'iax-functions/list'

interface SidebarSessionRow {
  readonly cwd?: string
  readonly retainedBy?: { readonly mainView?: number }
  readonly projectionValues?: { readonly workingDirectory?: unknown }
}

interface SidebarSessionsState {
  readonly byId?: Readonly<Record<string, SidebarSessionRow | undefined>>
  readonly projectionsBySession?: Readonly<Record<string, { readonly values?: { readonly workingDirectory?: unknown } } | undefined>>
}

interface SidebarWorkspacesState {
  readonly items?: readonly { readonly path?: string; readonly sessionIds?: readonly string[] }[]
}

/** Selector hook over the Session list state available to root sidebar slots. */
export type UseSessionsHook = <T>(selector: (state: SidebarSessionsState) => T) => T

/** Selector hook over the Workspace list state available to root sidebar slots. */
export type UseWorkspacesHook = <T>(selector: (state: SidebarWorkspacesState) => T) => T

/** Sidebar section inputs and actions supplied by this plugin. */
export type FrozenFunctionDockProps = {
  readonly wide: boolean
  readonly t: Translate
  readonly revision: number
  readonly openRun: (props: FrozenFunctionRunRequest) => void
  readonly openPublisher: (sessionId: string) => void
  readonly openAppPublisher: (sessionId: string) => void
  /** Current Session composer context read when a function is launched. */
  readonly composerOf: (sessionId: string) => { readonly draft: string; readonly inputActions?: AssistantDraftActions }
  readonly useSessions: UseSessionsHook
  readonly useWorkspaces: UseWorkspacesHook
}

function mainSessionId(state: SidebarSessionsState | undefined): string | undefined {
  if (state?.byId === undefined) return undefined
  for (const [id, row] of Object.entries(state.byId)) {
    if (row !== undefined && (row.retainedBy?.mainView ?? 0) > 0) return id
  }
  return undefined
}

function workingDirectoryOf(state: SidebarSessionsState | undefined, sessionId: string | undefined): string | undefined {
  if (state === undefined || sessionId === undefined) return undefined
  const projected = state.projectionsBySession?.[sessionId]?.values?.workingDirectory
  if (typeof projected === 'string' && projected !== '') return projected
  const row = state.byId?.[sessionId]
  const fromRow = row?.projectionValues?.workingDirectory
  if (typeof fromRow === 'string' && fromRow !== '') return fromRow
  return typeof row?.cwd === 'string' && row.cwd !== '' ? row.cwd : undefined
}

function workspacePathOf(
  state: SidebarWorkspacesState | undefined,
  sessionId: string | undefined,
  directory: string | undefined,
): string | undefined {
  if (directory !== undefined) return directory
  if (sessionId === undefined || !Array.isArray(state?.items)) return undefined
  return state.items.find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))?.path
}

/**
 * Function section in the left sidebar: collapsible header with refresh
 * and Publish actions, an optional search field, and a bounded vertical list of
 * functions that launch the run dialog. Hidden in the collapsed rail.
 * @param props - sidebar column state, locale, hooks, dialog actions and composer context.
 * @returns the sidebar section, or null while the sidebar is collapsed.
 */
export function FrozenFunctionDock(props: FrozenFunctionDockProps): ReactElement | null {
  const { wide, t, revision, openRun, openPublisher, openAppPublisher, composerOf, useSessions, useWorkspaces } = props
  const sessionId = useSessions(state => mainSessionId(state))
  const directory = useSessions(state => workingDirectoryOf(state, sessionId))
  const workspace = useWorkspaces(state => workspacePathOf(state, sessionId, directory))
  const [functions, setFunctions] = useState<readonly FrozenFunctionItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [warnings, setWarnings] = useState<readonly string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<FrozenFunctionItem | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  useEffect(() => {
    if (!wide) return
    const controller = new AbortController()
    const address = sessionId === undefined ? LIST_ROUTE : `${LIST_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`
    fetch(address, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    })
      .then(async (response) => {
        const body = await response.json().catch(() => null) as FrozenFunctionListResponse | { error?: string } | null
        if (!response.ok) {
          const reason = body !== null && 'error' in body && typeof body.error === 'string'
            ? body.error
            : `HTTP ${String(response.status)}`
          throw new Error(reason)
        }
        return body as FrozenFunctionListResponse
      })
      .then((body) => {
        if (controller.signal.aborted) return
        setFunctions(Array.isArray(body.functions) ? body.functions : [])
        setWarnings(body.warnings ?? [])
        setError(null)
        setLoaded(true)
      })
      .catch((failure) => {
        if (controller.signal.aborted) return
        setError(failure instanceof Error ? failure.message : String(failure))
      })
    return () => { controller.abort() }
  }, [wide, sessionId, directory, reload, revision])

  if (!wide) return null

  const filter = query.trim().toLocaleLowerCase()
  const visible = filter === '' ? functions : functions.filter(item =>
    [item.title, item.name, item.answers, t(item.scope === 'public' ? 'scopePublic' : 'scopePrivate')]
      .some(value => value.toLocaleLowerCase().includes(filter)))
  const openItem = (item: FrozenFunctionItem): void => {
    if (sessionId === undefined) {
      openRun({ item, canUseComposer: false, draft: '' })
      return
    }
    const composer = composerOf(sessionId)
    openRun({
      item,
      sessionId,
      ...(workspace === undefined ? {} : { workspace }),
      canUseComposer: true,
      draft: composer.draft,
      ...(composer.inputActions === undefined ? {} : { inputActions: composer.inputActions }),
    })
  }
  const closeDelete = (): void => {
    if (deleting) return
    setPendingDelete(null)
    setDeleteError(null)
  }
  const deleteItem = async (item: FrozenFunctionItem): Promise<void> => {
    if (deleting) return
    setDeleting(true)
    setDeleteError(null)
    try {
      const response = await fetch('iax-functions/delete', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ id: item.id, ...(sessionId === undefined ? {} : { sessionId }) }),
      })
      const body = await response.json().catch(() => null) as {
        readonly ok?: unknown
        readonly refused?: unknown
        readonly error?: unknown
      } | null
      if (!response.ok) {
        const reason = typeof body?.error === 'string' ? body.error : `HTTP ${String(response.status)}`
        throw new Error(reason)
      }
      if (body?.ok !== true) {
        const reason = typeof body?.refused === 'string' ? body.refused : t('deleteInvalidResponse')
        throw new Error(reason)
      }
      setPendingDelete(null)
      setReload(value => value + 1)
    } catch (failure) {
      setDeleteError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      <style>{DOCK_CSS}</style>
      <section style={SECTION} aria-label={t('title')} data-testid="frozen-function-dock">
        <div style={HEADER}>
          <button
            type="button"
            className="iax-frozen-function-header"
            style={HEADER_TOGGLE}
            aria-expanded={!collapsed}
            onClick={() => { setCollapsed(value => !value) }}
          >
            <span style={CARET} aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
            <span style={HEADER_TITLE}>{t('title')}</span>
            {functions.length > 0 && <span style={COUNT}>{functions.length}</span>}
          </button>
          <button
            type="button"
            className="iax-frozen-function-action"
            style={ACTION_BUTTON}
            aria-label={t('refresh')}
            title={t('refresh')}
            onClick={() => { setReload(value => value + 1) }}
          >
            ↻
          </button>
          {sessionId !== undefined && workspace !== undefined && (
            <>
              <button
                type="button"
                className="iax-frozen-function-action"
                style={PUBLISH}
                onClick={() => { openPublisher(sessionId) }}
              >
                {t('publish')}
              </button>
              <button
                type="button"
                className="iax-frozen-function-action"
                style={PUBLISH}
                onClick={() => { openAppPublisher(sessionId) }}
              >
                {t('publishApp')}
              </button>
            </>
          )}
        </div>
        {!collapsed && (
          <>
            {functions.length > 5 && (
              <input
                type="search"
                style={SEARCH}
                aria-label={t('search')}
                placeholder={t('search')}
                value={query}
                onChange={(event) => { setQuery(event.currentTarget.value) }}
              />
            )}
            {error !== null && <div style={ERROR} role="alert">{t('loadFailed', { reason: error })}</div>}
            {warnings.length > 0 && <div style={ERROR} role="status">{t('loadFailed', { reason: warnings.join('\n') })}</div>}
            {!loaded && error === null && <div style={EMPTY}>{t('loading')}</div>}
            {loaded && visible.length === 0 && <div style={EMPTY}>{t(functions.length === 0 ? 'noFunctions' : 'noMatches')}</div>}
            {visible.length > 0 && (
              <div style={LIST}>
                {visible.map((item) => {
                  const scopeLabel = item.scope === 'public' ? t('scopePublic') : t('scopePrivate')
                  const defects = item.offline?.defectsWithoutLlm ?? []
                  const description = item.answers === '' ? item.title : `${item.title}\n${item.answers}`
                  const tooltip = defects.length > 0
                    ? `${description}\n${t('defectsTitle')} ${defects.join('; ')}`
                    : description
                  return (
                    <div key={item.id} className="iax-frozen-function-row" style={ROW}>
                      <button
                        type="button"
                        className="iax-frozen-function-main"
                        style={ROW_MAIN}
                        title={tooltip}
                        aria-label={`${item.title} ${scopeLabel}`}
                        onClick={() => { openItem(item) }}
                      >
                        <img
                          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(item.iconSvg)}`}
                          width={20}
                          height={20}
                          alt=""
                          style={ICON}
                        />
                        <span style={ROW_TITLE}>{item.title}</span>
                        <span style={item.scope === 'public' ? SCOPE_PUBLIC : SCOPE_PRIVATE}>{scopeLabel}</span>
                        {defects.length > 0 && (
                          <span style={DEFECT} title={`${t('defectsTitle')} ${defects.join('; ')}`}>!</span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="iax-frozen-function-delete"
                        style={DELETE_BUTTON}
                        title={`${t('delete')} ${item.title}`}
                        aria-label={`${t('delete')} ${item.name}`}
                        onClick={() => { setDeleteError(null); setPendingDelete(item) }}
                      >
                        <IconTrashOutlineRegular size={14} />
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </>
        )}
      </section>
      {pendingDelete !== null && (
        <Modal open title={t('deleteTitle')} closeLabel={t('close')} onClose={closeDelete}>
          <div style={DELETE_BODY}>{t('deleteConfirm', { title: pendingDelete.title })}</div>
          {deleteError !== null && <div role="alert" style={DELETE_ERROR}>{t('deleteFailed', { reason: deleteError })}</div>}
          <div style={DELETE_ACTIONS}>
            <Button variant="outline" size="md" disabled={deleting} onClick={closeDelete}>
              {t('cancel')}
            </Button>
            <Button variant="primary" size="md" disabled={deleting} onClick={() => { void deleteItem(pendingDelete) }}>
              {t(deleting ? 'deleting' : 'delete')}
            </Button>
          </div>
        </Modal>
      )}
    </>
  )
}

const DOCK_CSS = `
.iax-frozen-function-row, .iax-frozen-function-main, .iax-frozen-function-delete,
.iax-frozen-function-header, .iax-frozen-function-action {
  box-sizing: border-box;
  cursor: pointer;
  font-family: inherit;
}
.iax-frozen-function-row:hover, .iax-frozen-function-header:hover, .iax-frozen-function-action:hover {
  background-color: var(--dsw-alias-interactive-bg-hover);
}
.iax-frozen-function-delete:hover {
  background-color: transparent;
  color: var(--dsw-alias-state-error-primary, #b42318);
}
.iax-frozen-function-main:focus-visible, .iax-frozen-function-delete:focus-visible,
.iax-frozen-function-header:focus-visible, .iax-frozen-function-action:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
`

const SECTION: CSSProperties = {
  flex: 'none', display: 'flex', flexDirection: 'column', gap: 2,
  minWidth: 0, margin: '0 0 8px',
}
const HEADER: CSSProperties = { display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }
const HEADER_TOGGLE: CSSProperties = {
  flex: '1 1 auto', minWidth: 0, display: 'flex', alignItems: 'center', gap: 6,
  height: 28, padding: '0 9px', border: 'none', borderInline: '3px solid transparent',
  borderRadius: 10, background: 'transparent', backgroundClip: 'padding-box',
  color: 'var(--dsw-alias-label-secondary, #475467)', fontSize: 12, fontWeight: 500,
  lineHeight: '18px', textAlign: 'left',
}
const CARET: CSSProperties = { flex: 'none', width: 10, fontSize: 10, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary, #667085)' }
const HEADER_TITLE: CSSProperties = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
const COUNT: CSSProperties = { flex: 'none', fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #667085)' }
const ACTION_BUTTON: CSSProperties = {
  flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  width: 24, height: 24, padding: 0, border: 'none', borderRadius: 6,
  background: 'transparent', color: 'var(--dsw-alias-label-tertiary, #667085)', fontSize: 13, lineHeight: '18px',
}
const PUBLISH: CSSProperties = {
  flex: 'none', height: 24, padding: '0 8px', borderRadius: 6,
  border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent',
  color: 'var(--dsw-alias-label-secondary, #475467)', fontSize: 12, lineHeight: '18px',
}
const SEARCH: CSSProperties = {
  boxSizing: 'border-box', width: '100%', height: 28, margin: '2px 0', padding: '0 9px',
  borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l2)',
  background: 'transparent', color: 'inherit', fontSize: 12,
}
const LIST: CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0,
  maxHeight: 'min(240px, 32vh)', overflowY: 'auto', overflowX: 'hidden', scrollbarWidth: 'thin',
}
const ROW: CSSProperties = {
  flex: 'none', width: '100%', minWidth: 0, display: 'flex', alignItems: 'center', gap: 2,
  minHeight: 32, padding: '0 4px 0 0', border: 'none', borderInline: '3px solid transparent',
  borderRadius: 10, background: 'transparent', backgroundClip: 'padding-box',
  color: 'var(--dsw-alias-label-primary, #1f2328)', fontSize: 13, lineHeight: '20px',
}
const ROW_MAIN: CSSProperties = {
  flex: '1 1 auto', minWidth: 0, display: 'flex', alignItems: 'center', gap: 8,
  minHeight: 32, padding: '5px 4px 5px 9px', border: 'none', borderRadius: 8,
  background: 'transparent', color: 'inherit', fontSize: 'inherit', lineHeight: 'inherit',
  textAlign: 'left', cursor: 'pointer',
}
const DELETE_BUTTON: CSSProperties = {
  flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  width: 24, height: 24, padding: 0, border: 'none', borderRadius: 6, background: 'transparent',
  color: 'var(--dsw-alias-label-tertiary, #667085)', cursor: 'pointer',
}
const ICON: CSSProperties = { display: 'block', flex: 'none', borderRadius: 5 }
const ROW_TITLE: CSSProperties = { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
const SCOPE_PUBLIC: CSSProperties = {
  flex: 'none', padding: '0 5px', borderRadius: 4, fontSize: 10, lineHeight: '16px',
  background: 'var(--dsw-alias-state-business-tertiary, #e4edfd)',
  color: 'var(--dsw-alias-state-business-primary, #1d5fd0)',
}
const SCOPE_PRIVATE: CSSProperties = {
  flex: 'none', padding: '0 5px', borderRadius: 4, fontSize: 10, lineHeight: '16px',
  background: 'var(--dsw-alias-bg-layer-2, #eef1f4)',
  color: 'var(--dsw-alias-label-secondary, #475467)',
}
const DEFECT: CSSProperties = {
  flex: 'none', width: 14, height: 14, borderRadius: 999, fontSize: 10, lineHeight: '14px',
  textAlign: 'center', fontWeight: 500,
  background: 'var(--dsw-alias-state-warn-tertiary, #fef5e7)',
  color: 'var(--dsw-alias-state-warn-primary, #9a5b00)',
}
const EMPTY: CSSProperties = {
  padding: '2px 12px 4px', fontSize: 12, lineHeight: '18px',
  color: 'var(--dsw-alias-label-tertiary, #667085)',
}
const ERROR: CSSProperties = {
  padding: '2px 12px 4px', fontSize: 11, lineHeight: '16px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
  color: 'var(--dsw-alias-state-error-primary, #b42318)',
}
const DELETE_BODY: CSSProperties = {
  marginBottom: 14, fontSize: 13, lineHeight: '20px',
  color: 'var(--dsw-alias-label-secondary, #475467)',
}
const DELETE_ERROR: CSSProperties = {
  marginBottom: 12, padding: '6px 8px', borderRadius: 6, fontSize: 12, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
  background: 'var(--dsw-alias-file-diff-deleted-bg, #fdecec)',
  color: 'var(--dsw-alias-state-error-primary, #b42318)',
}
const DELETE_ACTIONS: CSSProperties = { display: 'flex', justifyContent: 'flex-end', gap: 8 }
