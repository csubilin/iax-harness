import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Translate } from './types'

/** The browser route that lists publishable functions across workspaces. */
export const FUNCTIONS_ROUTE = 'iax-app-publisher/functions'
/** The browser route that publishes a desktop app from published functions. */
export const APP_PUBLISH_ROUTE = 'iax-app-publisher/publish'

type AppBase = 'mining' | 'architecture' | 'civil'

interface PublishableFunction {
  readonly id: string
  readonly scope: 'private' | 'public'
  readonly name: string
  readonly title: string
  readonly workspace?: string
  readonly workspaceTitle?: string
  readonly publishable: boolean
  readonly reason?: string
}

interface PublishResponse {
  readonly ok: boolean
  readonly output?: string
  readonly installer?: string
  readonly refused?: string
  readonly error?: string
}

async function request<T>(url: string, signal: AbortSignal, body?: Record<string, unknown>): Promise<T> {
  const init: RequestInit = body === undefined ? { signal } : {
    signal, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }
  const response = await fetch(url, init)
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: string; refused?: string } | null
    throw new Error(payload?.error ?? payload?.refused ?? `HTTP ${response.status}`)
  }
  return await response.json() as T
}

function defaultOut(base: AppBase): string {
  return `dist/${base}-app`
}

interface AppPublisherProps {
  readonly sessionId: string
  readonly t: Translate
  readonly onClose: () => void
}

/**
 * Publish a desktop app from published functions: public functions and
 * every workspace's private ones, around the Mining, Architecture or Civil
 * native program.
 * @param props - session id, localized strings and close callback.
 * @returns the publication form and its current result.
 */
export function FrozenFunctionAppPublisher({ sessionId, t, onClose }: AppPublisherProps) {
  const publishing = useRef(false)
  const [functions, setFunctions] = useState<readonly PublishableFunction[] | null>(null)
  const [warnings, setWarnings] = useState<readonly string[]>([])
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [base, setBase] = useState<AppBase>('mining')
  const [title, setTitle] = useState('')
  const [out, setOut] = useState(defaultOut('mining'))
  const [outEdited, setOutEdited] = useState(false)
  const [force, setForce] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<PublishResponse | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void request<{ functions?: PublishableFunction[]; warnings?: string[] }>(
      `${FUNCTIONS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, controller.signal,
    )
      .then((value) => {
        if (controller.signal.aborted) return
        setFunctions(Array.isArray(value.functions) ? value.functions : [])
        setWarnings(Array.isArray(value.warnings) ? value.warnings : [])
      })
      .catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message) })
    return () => { controller.abort() }
  }, [sessionId])

  const groups = new Map<string, { label: string; items: PublishableFunction[] }>()
  for (const item of functions ?? []) {
    const key = item.scope === 'public' ? 'public' : `private:${item.workspace ?? ''}`
    const label = item.scope === 'public'
      ? t('scopePublic')
      : t('privateGroup', { workspace: item.workspaceTitle ?? item.workspace ?? '' })
    const group = groups.get(key)
    if (group === undefined) groups.set(key, { label, items: [item] })
    else group.items.push(item)
  }
  const orderedGroups = [...groups.entries()].sort(([left], [right]) => {
    if (left === 'public') return -1
    if (right === 'public') return 1
    return left.localeCompare(right)
  })
  const chosen = (functions ?? []).filter(item => item.publishable && selected.has(item.id))
  const chosenNames = new Set(chosen.map(item => item.name))

  const toggle = (item: PublishableFunction, checked: boolean): void => {
    setSelected((current) => {
      const next = new Set(current)
      if (checked) next.add(item.id)
      else next.delete(item.id)
      return next
    })
    setResult(null)
  }

  const publish = async (): Promise<void> => {
    if (publishing.current || chosen.length === 0 || out.trim() === '') return
    publishing.current = true
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const value = await request<PublishResponse>(APP_PUBLISH_ROUTE, new AbortController().signal, {
        sessionId,
        base,
        out,
        force,
        builtins: [],
        functions: chosen.map(item => ({
          scope: item.scope,
          name: item.name,
          ...(item.workspace === undefined ? {} : { workspace: item.workspace }),
        })),
        ...(title.trim() === '' ? {} : { title: title.trim() }),
      })
      setResult(value)
      if (value.ok === false) {
        setError(t('appPublishFailed', { reason: value.refused ?? value.error ?? '' }))
      }
    }
    catch (failure) {
      setError(t('appPublishFailed', { reason: failure instanceof Error ? failure.message : String(failure) }))
    }
    finally {
      publishing.current = false
      setBusy(false)
    }
  }

  return (
    <Modal open title={t('publishAppTitle')} closeLabel={t('close')}
      onClose={() => { if (!publishing.current) onClose() }}>
      <form style={FORM} onSubmit={(event) => { event.preventDefault(); void publish() }}>
        <label style={FIELD_LABEL}>{t('appTarget')}
          <select style={FIELD} value={base} disabled={busy}
            onChange={(event) => {
              const next = event.currentTarget.value as AppBase
              setBase(next)
              if (!outEdited) setOut(defaultOut(next))
              setResult(null)
            }}>
            <option value="mining">{t('baseMining')}</option>
            <option value="architecture">{t('baseArchitecture')}</option>
            <option value="civil">{t('baseCivil')}</option>
          </select>
        </label>
        <div style={FIELD_LABEL}>{t('selectFunctions')}</div>
        {functions === null && error === null && <div role="status">{t('loadingAppFunctions')}</div>}
        {functions !== null && !functions.some(item => item.publishable) && (
          <div role="status">{t('noPublishableFunctions')}</div>
        )}
        {functions !== null && orderedGroups.length > 0 && (
          <div style={GROUPS}>
            {orderedGroups.map(([groupKey, group]) => (
              <fieldset key={groupKey} style={GROUP}>
                <legend style={LEGEND}>{group.label}</legend>
                {group.items.map((item) => {
                  const checked = selected.has(item.id)
                  const nameTaken = !checked && chosenNames.has(item.name)
                  const unavailable = !item.publishable || nameTaken
                  const reason = item.reason ?? (nameTaken ? t('appFunctionNameTaken', { name: item.name }) : undefined)
                  return (
                    <label key={item.id} style={ITEM} title={reason ?? item.title}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={unavailable || busy}
                        onChange={(event) => { toggle(item, event.currentTarget.checked) }}
                      />
                      <span style={unavailable ? ITEM_DISABLED : ITEM_TITLE}>{item.title}</span>
                      {reason !== undefined && (
                        <span style={REASON}>{reason}</span>
                      )}
                    </label>
                  )
                })}
              </fieldset>
            ))}
          </div>
        )}
        {warnings.length > 0 && <div role="status" style={WARNING}>{warnings.join('\n')}</div>}
        <label style={FIELD_LABEL}>{t('appTitle')}
          <input style={FIELD} type="text" value={title} disabled={busy}
            onChange={(event) => { setTitle(event.currentTarget.value) }} />
        </label>
        <label style={FIELD_LABEL}>{t('appOut')}
          <input style={FIELD} type="text" value={out} disabled={busy}
            onChange={(event) => { setOut(event.currentTarget.value); setOutEdited(true) }} />
        </label>
        <label style={CHECK_LABEL}>
          <input type="checkbox" checked={force} disabled={busy}
            onChange={(event) => { setForce(event.currentTarget.checked) }} />
          {t('replaceOutput')}
        </label>
        {busy && <div role="status">{t('publishingApp')}</div>}
        {error !== null && <div role="alert" style={ERROR}>{error}</div>}
        {result?.ok === true && (
          <div role="status" style={SUCCESS}>{t('appPublished', { path: result.output ?? result.installer ?? '' })}</div>
        )}
        <div style={ACTIONS}>
          <button type="submit" style={FIELD} disabled={busy || chosen.length === 0 || out.trim() === ''}>
            {t(busy ? 'publishingApp' : 'publishAppSubmit')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

const FORM: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 8, overflowWrap: 'anywhere' }
const FIELD_LABEL: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4 }
const FIELD: CSSProperties = {
  minWidth: 0, padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2)',
  background: 'var(--dsw-alias-bg-base)', color: 'inherit', fontSize: 'inherit',
}
const GROUPS: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 260, overflowY: 'auto' }
const GROUP: CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 4, margin: 0, padding: '6px 8px 8px',
  border: '0.5px solid var(--dsw-alias-border-l1, #e4e7ec)', borderRadius: 8,
}
const LEGEND: CSSProperties = {
  padding: '0 4px', fontSize: 12, color: 'var(--dsw-alias-label-secondary, #475467)',
}
const ITEM: CSSProperties = { display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, minWidth: 0 }
const ITEM_TITLE: CSSProperties = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
const ITEM_DISABLED: CSSProperties = { ...ITEM_TITLE, color: 'var(--dsw-alias-label-tertiary, #667085)' }
const REASON: CSSProperties = {
  flex: '1 1 auto', minWidth: 0, fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #667085)',
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
}
const CHECK_LABEL: CSSProperties = { display: 'flex', alignItems: 'center', gap: 6 }
const WARNING: CSSProperties = { fontSize: 11, color: 'var(--dsw-alias-state-warn-primary, #9a5b00)' }
const ERROR: CSSProperties = { color: 'var(--dsw-alias-state-error-primary, #b42318)', whiteSpace: 'pre-wrap' }
const SUCCESS: CSSProperties = { color: 'var(--dsw-alias-state-success-primary, #067647)', fontSize: 12 }
const ACTIONS: CSSProperties = { display: 'flex', gap: 8, justifyContent: 'flex-end' }
