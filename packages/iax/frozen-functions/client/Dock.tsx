import { useEffect, useState, type CSSProperties, type ReactElement } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  FrozenFunctionItem, FrozenFunctionListResponse,
} from './types'
import type { FrozenFunctionDialogProps } from './Dialog'

/** The browser route that lists functions; relative so a subpath deployment works. */
export const LIST_ROUTE = 'iax-functions/list'

/** Launcher slot props and the root dialog actions supplied by this plugin. */
export type FrozenFunctionDockProps = PropsRuntime<'conversation.composer.launchers'> & PropsLocale<'iaxFrozenFunctions'> & {
  readonly revision: number
  readonly openRun: (props: Omit<FrozenFunctionDialogProps, 't' | 'onClose'>) => void
  readonly openPublisher: (sessionId: string) => void
}

/**
 * The strip of frozen functions shown above the composer in the New Session
 * hero and in every session. A single horizontally scrollable row keeps the
 * height fixed as functions accumulate.
 * @param props - session standard props plus the locale seat.
 * @returns the dock and its dialog, or null when there is nothing to show.
 */
export function FrozenFunctionDock(props: FrozenFunctionDockProps): ReactElement {
  return <WorkspaceDock key={JSON.stringify([props.sessionId, props.workspace])} {...props} />
}

function WorkspaceDock({ sessionId, workspace, running, useInput, inputActions, canUseComposer, t,
  revision, openRun, openPublisher }: FrozenFunctionDockProps) {
  const draft = useInput(state => state.draft) ?? ''
  const [functions, setFunctions] = useState<readonly FrozenFunctionItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [warnings, setWarnings] = useState<readonly string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [query, setQuery] = useState('')

  useEffect(() => {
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
  }, [sessionId, running, reload, revision])

  if (!loaded && error === null) return null
  const filter = query.trim().toLocaleLowerCase()
  const visible = filter === '' ? functions : functions.filter(item =>
    [item.title, item.name, item.answers, t(item.scope === 'public' ? 'scopePublic' : 'scopePrivate')]
      .some(value => value.toLocaleLowerCase().includes(filter)))
  return (
    <>
      <section style={ROOT} aria-label={t('title')} data-testid="frozen-function-dock">
        <div style={CARD}>
          <div style={HEADER}>
            <span style={HEADER_TITLE}>{t('title')}</span>
            {functions.length > 5 && (
              <input type="search" style={SEARCH} aria-label={t('search')} placeholder={t('search')}
                value={query} onChange={(event) => { setQuery(event.currentTarget.value) }} />
            )}
            <button
              type="button"
              style={REFRESH}
              aria-label={t('refresh')}
              title={t('refresh')}
              onClick={() => { setReload(value => value + 1) }}
            >
              ↻
            </button>
            {sessionId !== undefined && workspace !== undefined && (
              <button type="button" style={PUBLISH} onClick={() => { openPublisher(sessionId) }}>{t('publish')}</button>
            )}
          </div>
          {error !== null && (
            <div style={ERROR} role="alert">{t('loadFailed', { reason: error })}</div>
          )}
          {warnings.length > 0 && <div style={ERROR} role="status">{t('loadFailed', { reason: warnings.join('\n') })}</div>}
          {visible.length === 0 && <div style={STRIP}>{t(functions.length === 0 ? 'noFunctions' : 'noMatches')}</div>}
          {visible.length > 0 && <div style={STRIP}>
            {visible.map((item) => {
              const scopeLabel = item.scope === 'public' ? t('scopePublic') : t('scopePrivate')
              const defects = item.offline?.defectsWithoutLlm ?? []
              const tooltip = defects.length > 0
                ? `${item.answers}\n${t('defectsTitle')} ${defects.join('; ')}`
                : item.answers
              return (
                <button
                  key={item.id}
                  type="button"
                  style={CHIP}
                  title={tooltip}
                  onClick={() => { openRun({ item, sessionId, draft, canUseComposer,
                    ...(inputActions === undefined ? {} : { inputActions }) }) }}
                >
                  <img
                    src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(item.iconSvg)}`}
                    width={20}
                    height={20}
                    alt=""
                    style={CHIP_ICON}
                  />
                  <span style={CHIP_TITLE}>{item.title}</span>
                  <span style={item.scope === 'public' ? SCOPE_PUBLIC : SCOPE_PRIVATE}>{scopeLabel}</span>
                  {defects.length > 0 && (
                    <span style={DEFECT} title={`${t('defectsTitle')} ${defects.join('; ')}`}>!</span>
                  )}
                </button>
              )
            })}
          </div>}
        </div>
      </section>
    </>
  )
}

/* Same width contract as the todo/queue docks above the composer card. */
const ROOT: CSSProperties = {
  boxSizing: 'border-box', flex: 'none', margin: '0 auto',
  width: 'calc(100% - var(--dsh-composer-side-clearance, 0px) - var(--dsh-composer-side-clearance, 0px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px))',
  maxWidth: 'calc(var(--dsh-composer-card-max-width, 720px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px))',
  padding: '0 var(--dsh-composer-dock-inset, 0px)',
}
const CARD: CSSProperties = {
  boxSizing: 'border-box', width: '100%', overflow: 'hidden',
  borderRadius: 'var(--dsw-radius-lg, 12px)',
  border: '0.5px solid var(--dsw-alias-border-l1, #e4e7ec)',
  background: 'var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1, #ffffff))',
  backdropFilter: 'var(--dsw-menu-backdrop-filter, none)',
}
const HEADER: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px 2px',
}
const HEADER_TITLE: CSSProperties = {
  flex: 'none', fontSize: 12, fontWeight: 500, color: 'var(--dsw-alias-label-secondary, #475467)',
}
const SEARCH: CSSProperties = {
  minWidth: 0, width: 'min(100%, 180px)', padding: '3px 6px', fontSize: 12, borderRadius: 6,
  color: 'inherit', background: 'transparent', border: '1px solid var(--dsw-alias-border-l2)',
}
const REFRESH: CSSProperties = {
  flex: 'none', marginLeft: 'auto', width: 22, height: 22, border: 'none', borderRadius: 5,
  background: 'transparent', cursor: 'pointer', fontSize: 13, lineHeight: '18px',
  color: 'var(--dsw-alias-label-tertiary, #667085)',
}
const PUBLISH: CSSProperties = {
  flex: 'none', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6,
  padding: '3px 8px', background: 'transparent', color: 'inherit', fontSize: 12, cursor: 'pointer',
}
const STRIP: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px 8px',
  overflowX: 'auto', overflowY: 'hidden', scrollbarWidth: 'thin', fontSize: 12,
}
const CHIP: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 6, flex: 'none', maxWidth: 240,
  padding: '4px 8px', borderRadius: 8, cursor: 'pointer', fontSize: 12,
  border: '0.5px solid var(--dsw-alias-border-l2, #d0d7de)',
  background: 'transparent', color: 'var(--dsw-alias-label-primary, #1f2328)',
}
const CHIP_ICON: CSSProperties = { display: 'block', flex: 'none', borderRadius: 5 }
const CHIP_TITLE: CSSProperties = {
  minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
}
const SCOPE_PUBLIC: CSSProperties = {
  flex: 'none', padding: '0 5px', borderRadius: 4, fontSize: 10, lineHeight: '16px',
  background: 'var(--dsw-alias-state-business-bg, #e8f1ff)',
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
  background: 'var(--dsw-alias-state-warn-bg, #fff5e5)',
  color: 'var(--dsw-alias-state-warn-primary, #9a5b00)',
}
const ERROR: CSSProperties = {
  padding: '2px 12px 6px', fontSize: 11, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
  color: 'var(--dsw-alias-state-error-primary, #b42318)',
}
