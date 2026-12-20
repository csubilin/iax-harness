import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { FrozenFunctionOffline, Translate } from './types'

interface Workflow {
  readonly name: string
  readonly title: string
}

interface Publication {
  readonly ok: boolean
  readonly publicEligible?: boolean
  readonly reasons?: readonly string[]
  readonly findings?: readonly { message: string }[]
  readonly refused?: string
  readonly offline?: FrozenFunctionOffline
  readonly frozenParameters?: Record<string, unknown>
}

async function request<T>(url: string, signal: AbortSignal, body?: Record<string, unknown>): Promise<T> {
  const init: RequestInit = body === undefined ? { signal } : {
    signal, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }
  const response = await fetch(url, init)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.json() as T
}

interface PublisherProps {
  readonly sessionId: string
  readonly t: Translate
  readonly onClose: () => void
  readonly onPublished: () => void
}

/**
 * Publish a workspace capability package using the same preflight and store as the tool.
 * @param props - session id, localized strings and dialog callbacks.
 * @returns the publication form and its current preflight or result.
 */
export function FrozenFunctionPublisher({ sessionId, t, onClose, onPublished }: PublisherProps) {
  const inFlight = useRef<AbortController | null>(null)
  const [workflows, setWorkflows] = useState<readonly Workflow[] | null>(null)
  const [name, setName] = useState('')
  const [scope, setScope] = useState<'private' | 'public'>('private')
  const [replace, setReplace] = useState(false)
  const [preview, setPreview] = useState<Publication | null>(null)
  const [result, setResult] = useState<Publication | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [publishing, setPublishing] = useState(false)

  useEffect(() => () => { inFlight.current?.abort() }, [])

  useEffect(() => {
    const controller = new AbortController()
    void request<{ workflows: Workflow[] }>(`iax-functions/workflows?sessionId=${encodeURIComponent(sessionId)}`, controller.signal)
      .then((value) => { if (!controller.signal.aborted) setWorkflows(value.workflows) })
      .catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message) })
    return () => { controller.abort() }
  }, [sessionId])

  useEffect(() => {
    if (name === '') return
    const controller = new AbortController()
    void request<Publication>('iax-functions/publish', controller.signal, { sessionId, name, scope: 'private', preview: true })
      .then((value) => { if (!controller.signal.aborted) setPreview(value) })
      .catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message) })
    return () => { controller.abort() }
  }, [sessionId, name])

  const publish = async (): Promise<void> => {
    if (inFlight.current !== null || preview?.ok !== true || result?.ok === true) return
    if (scope === 'public' && preview.publicEligible !== true) return
    const controller = new AbortController()
    inFlight.current = controller
    setPublishing(true)
    setResult(null)
    setError(null)
    try {
      const value = await request<Publication>('iax-functions/publish', controller.signal, { sessionId, name, scope, replace })
      if (controller.signal.aborted) return
      setResult(value)
      if (value.ok) onPublished()
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      inFlight.current = null
      if (!controller.signal.aborted) setPublishing(false)
    }
  }

  const refusal = result?.refused ?? preview?.refused
  const findings = result?.findings ?? preview?.findings ?? []
  const reasons = result?.reasons ?? preview?.reasons ?? []
  const defects = preview?.offline?.defectsWithoutLlm ?? []
  const frozen = Object.entries(preview?.frozenParameters ?? {})
  return (
    <Modal open title={t('publishTitle')} closeLabel={t('close')} onClose={onClose}>
      <form style={FORM} onSubmit={(event) => { event.preventDefault(); void publish() }}>
        {workflows !== null && workflows.length === 0 && <div role="status">{t('noWorkflows')}</div>}
        {workflows === null && error === null && <div role="status">{t('loadingWorkflows')}</div>}
        {workflows !== null && workflows.length > 0 && (
          <label style={FORM}>{t('workflow')}
            <select style={FIELD} value={name} disabled={publishing} onChange={(event) => {
              setName(event.currentTarget.value)
              setScope('private')
              setReplace(false)
              setPreview(null)
              setResult(null)
              setError(null)
            }}>
              <option value="">{t('chooseWorkflow')}</option>
              {workflows.map(workflow => <option key={workflow.name} value={workflow.name}>{workflow.title}</option>)}
            </select>
          </label>
        )}
        {name !== '' && preview === null && error === null && <div role="status">{t('checkingWorkflow')}</div>}
        {preview?.ok === true && (
          <>
            <label style={FORM}>{t('scope')}
              <select style={FIELD} value={scope} disabled={publishing || result?.ok === true}
                onChange={(event) => { setScope(event.currentTarget.value === 'public' ? 'public' : 'private'); setResult(null) }}>
                <option value="private">{t('privateWorkspace')}</option>
                <option value="public" disabled={preview.publicEligible !== true}>{t('publicWorkspaces')}</option>
              </select>
            </label>
            {reasons.length > 0 && <div>{t('publicUnavailable')}<ul style={LIST}>{reasons.map(reason => <li key={reason}>{reason}</li>)}</ul></div>}
            {defects.length > 0 && <div>{t('defectsTitle')}<ul style={LIST}>{defects.map(defect => <li key={defect}>{defect}</li>)}</ul></div>}
            {frozen.length > 0 && <div>{t('frozenInputs')}<ul style={LIST}>{frozen.map(([parameter, value]) => <li key={parameter}>{parameter} = {JSON.stringify(value)}</li>)}</ul></div>}
            <label><input type="checkbox" checked={replace} disabled={publishing || result?.ok === true}
              onChange={(event) => { setReplace(event.currentTarget.checked) }} /> {t('replacePublication')}</label>
          </>
        )}
        {error !== null && <div role="alert">{t('publishFailed', { reason: error })}</div>}
        {refusal !== undefined && <div role="alert">{t('publishFailed', { reason: refusal })}
          {findings.length > 0 && <ul style={LIST}>{findings.map(item => <li key={item.message}>{item.message}</li>)}</ul>}
        </div>}
        {result?.ok === true && <div role="status">{t('published')}</div>}
        <div style={ACTIONS}>
          <button type="submit" style={FIELD} disabled={publishing || preview?.ok !== true || result?.ok === true}>
            {t(publishing ? 'publishing' : 'publish')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

const FORM: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 8, overflowWrap: 'anywhere' }
const FIELD: CSSProperties = {
  minWidth: 0, padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2)',
  background: 'var(--dsw-alias-bg-base)', color: 'inherit', fontSize: 'inherit',
}
const LIST: CSSProperties = { margin: '4px 0 0', paddingInlineStart: 20 }
const ACTIONS: CSSProperties = { display: 'flex', gap: 8, justifyContent: 'flex-end' }
