import { useEffect, useId, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { buildArguments, initialValues, type FieldIssue } from './format'
import type {
  AssistantDraftActions, FrozenFunctionInputDeclaration, FrozenFunctionItem, FrozenFunctionRuntime, Translate,
} from './types'

/** The browser route that runs one function; relative so a subpath deployment works. */
export const RUN_ROUTE = 'iax-functions/run'

export interface FrozenFunctionDialogProps {
  readonly item: FrozenFunctionItem
  readonly sessionId?: string | undefined
  readonly canUseComposer: boolean
  /** Current composer draft, preserved when the assistant prompt is added. */
  readonly draft?: string
  readonly t: Translate
  readonly inputActions?: AssistantDraftActions
  readonly onClose: () => void
}

function issueText(issues: readonly FieldIssue[], t: Translate): string {
  const required = issues.filter(issue => issue.reason === 'required').map(issue => issue.name)
  const invalid = issues.filter(issue => issue.reason !== 'required').map(issue => issue.name)
  const lines: string[] = []
  if (required.length > 0) lines.push(t('fillRequired', { names: required.join(', ') }))
  if (invalid.length > 0) lines.push(t('invalidFields', { names: invalid.join(', ') }))
  return lines.join('\n')
}

function Field({
  declaration, value, onChange, t,
}: {
  readonly declaration: FrozenFunctionInputDeclaration
  readonly value: string
  readonly onChange: (value: string) => void
  readonly t: Translate
}) {
  const id = useId()
  const choices = declaration.choices ?? []
  let control
  if (declaration.kind === 'enum' || declaration.kind === 'boolean') {
    const options = declaration.kind === 'boolean'
      ? [
        { value: '', label: '—' },
        { value: 'true', label: 'true' },
        { value: 'false', label: 'false' },
      ]
      : [
        { value: '', label: '—' },
        ...choices.map(choice => ({ value: choice, label: choice })),
      ]
    control = (
      <select id={id} style={CONTROL} value={value} onChange={(event) => { onChange(event.target.value) }}>
        {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    )
  } else {
    control = (
      <input
        id={id}
        style={CONTROL}
        type={declaration.kind === 'number' ? 'number' : 'text'}
        step={declaration.kind === 'number' ? 'any' : undefined}
        value={value}
        placeholder={choices.length > 0 && declaration.kind !== 'enum'
          ? t('choicesHint', { choices: choices.join(', ') })
          : undefined}
        onChange={(event) => { onChange(event.target.value) }}
      />
    )
  }
  return (
    <div style={FIELD}>
      <label htmlFor={id} style={FIELD_LABEL}>
        <span>{declaration.name}</span>
        {declaration.required === true && <span style={REQUIRED}>{t('requiredMark')}</span>}
        <span style={KIND}>{declaration.kind}</span>
      </label>
      {declaration.means !== undefined && declaration.means !== '' && <div style={FIELD_MEANS}>{declaration.means}</div>}
      {control}
      {declaration.choices !== undefined && declaration.choices.length > 0
        && declaration.kind !== 'enum' && declaration.kind !== 'boolean' && (
        <div style={FIELD_HINT}>{t('choicesHint', { choices: declaration.choices.join(', ') })}</div>
      )}
      {declaration.why_not_inferred !== undefined && declaration.why_not_inferred !== '' && (
        <div style={FIELD_HINT}>{t('whyNotInferred', { reason: declaration.why_not_inferred })}</div>
      )}
      {declaration.note !== undefined && declaration.note !== '' && <div style={FIELD_HINT}>{declaration.note}</div>}
    </div>
  )
}

/**
 * Parameter form and result view for one frozen function. Rendered into a
 * body portal so the composer's stacking context cannot clip it.
 * @param props - the function, runtime facts, session id, locale and close callback.
 * @returns the dialog element tree.
 */
export function FrozenFunctionDialog(props: FrozenFunctionDialogProps): ReactElement | null {
  const { item, sessionId, canUseComposer, draft = '', t, inputActions, onClose } = props
  const requestRef = useRef<AbortController | null>(null)
  const [values, setValues] = useState<Record<string, string>>(() => initialValues(item))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<Record<string, unknown> | null>(null)
  const [runtime, setRuntime] = useState<FrozenFunctionRuntime | null>(null)
  const assistanceAvailable = runtime?.aiAvailable === true && inputActions !== undefined

  useEffect(() => () => { requestRef.current?.abort() }, [])
  useEffect(() => {
    if (sessionId === undefined || !canUseComposer || inputActions === undefined) return
    const controller = new AbortController()
    void fetch(`iax-functions/runtime?sessionId=${encodeURIComponent(sessionId)}`, { signal: controller.signal })
      .then(async response => response.ok ? await response.json() as FrozenFunctionRuntime : null)
      .then((value) => { if (!controller.signal.aborted) setRuntime(value) })
      .catch((_failure) => { if (!controller.signal.aborted) setRuntime(null) })
    return () => { controller.abort() }
  }, [sessionId, canUseComposer, inputActions])

  if (typeof document === 'undefined') return null

  const scopeLabel = item.scope === 'public' ? t('scopePublic') : t('scopePrivate')
  const defects = item.offline?.defectsWithoutLlm ?? []
  const manual = item.offline?.manualInputs ?? []
  const optional = item.inputs.optional
  let manualNotice: 'manualNotice' | 'noSessionNotice' | 'offlineNotice' = 'manualNotice'
  if (sessionId === undefined) manualNotice = 'noSessionNotice'
  else if (!canUseComposer || runtime !== null) manualNotice = 'offlineNotice'

  const submit = async (): Promise<void> => {
    if (requestRef.current !== null) return
    const built = buildArguments(item.inputs, values, item.frozenParameters)
    if (built.issues.length > 0) {
      setError(issueText(built.issues, t))
      return
    }
    const controller = new AbortController()
    requestRef.current = controller
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const response = await fetch(RUN_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId, id: item.id, arguments: built.arguments }),
        signal: controller.signal,
      })
      const body = await response.json().catch(() => null) as Record<string, unknown> | null
      if (controller.signal.aborted) return
      if (!response.ok) {
        const reason = typeof body?.error === 'string' ? body.error : `HTTP ${String(response.status)}`
        setError(t('runFailed', { reason }))
        return
      }
      if (typeof body?.ok !== 'boolean') throw new Error(t('invalidResponse'))
      setResult(body)
    } catch (failure) {
      if (controller.signal.aborted) return
      setError(t('runFailed', { reason: failure instanceof Error ? failure.message : String(failure) }))
    } finally {
      if (requestRef.current === controller) requestRef.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  const statusText = (): string | null => {
    if (result === null) return null
    if (result.ok === true) return t('completedLocally')
    if (result.needs_input === true) {
      const missing = Array.isArray(result.missing) ? result.missing.map(String) : []
      return t('needsInput', { names: missing.join(', ') })
    }
    const refused = typeof result.refused === 'string' ? result.refused : String(result.error ?? result.stderr ?? t('invalidResponse'))
    return t('refused', { reason: refused })
  }

  const iconUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(item.iconSvg)}`
  return (
    <Modal open headless title={item.title} onClose={onClose}>
      <div style={CARD}>
        <div style={HEADER}>
          <img src={iconUrl} width={36} height={36} alt="" style={ICON} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={TITLE}>{item.title}</div>
            <div style={SUBTITLE}>
              <span style={item.scope === 'public' ? SCOPE_PUBLIC : SCOPE_PRIVATE}>{scopeLabel}</span>
            </div>
          </div>
          <button type="button" style={ICON_BUTTON} aria-label={t('close')} onClick={onClose}>×</button>
        </div>
        {item.answers !== '' && <div style={ANSWERS}>{item.answers}</div>}

        {assistanceAvailable
          ? (
            <div style={INFO} role="status">
              <span style={{ flex: 1 }}>{t('aiNotice')}</span>
              {inputActions !== undefined && (
                <button
                  type="button"
                  style={SECONDARY}
                  disabled={busy}
                  onClick={() => {
                    const built = buildArguments(item.inputs, values, item.frozenParameters)
                    const invalid = built.issues.filter(issue => issue.reason !== 'required')
                    if (invalid.length > 0) { setError(issueText(invalid, t)); return }
                    const prompt = t('aiPrompt', { id: item.id, arguments: JSON.stringify(built.arguments) })
                    const end = inputActions.captureInsertion()
                    const text = draft === '' ? prompt : `\n${prompt}\n`
                    if (!inputActions.insertText(text, { ...end, start: end.end })) { setError(t('draftUnavailable')); return }
                    onClose()
                  }}
                >
                  {t('aiInfer')}
                </button>
              )}
            </div>
          )
          : <div style={WARN} role="status">{t(manualNotice)}</div>}

        {defects.length > 0 && (
          <div style={WARN}>
            <strong>{t('defectsTitle')}</strong>
            <ul style={LIST}>
              {defects.map(defect => <li key={defect}>{defect}</li>)}
            </ul>
          </div>
        )}
        {manual.length > 0 && (
          <div style={HINT}>
            <strong>{t('manualInputsTitle')}</strong> {manual.join(', ')}
          </div>
        )}

        <form
          style={FORM}
          onSubmit={(event) => { event.preventDefault(); void submit() }}
        >
          {item.inputs.required.map(declaration => (
            <Field
              key={declaration.name}
              declaration={declaration}
              value={values[declaration.name] ?? ''}
              onChange={(value) => { setValues(current => ({ ...current, [declaration.name]: value })) }}
              t={t}
            />
          ))}
          {optional.length > 0 && (
            <details style={DETAILS}>
              <summary style={SUMMARY}>{t('optionalSection', { count: optional.length })}</summary>
              <div style={FORM}>
                {optional.map(declaration => (
                  <Field
                    key={declaration.name}
                    declaration={declaration}
                    value={values[declaration.name] ?? ''}
                    onChange={(value) => { setValues(current => ({ ...current, [declaration.name]: value })) }}
                    t={t}
                  />
                ))}
              </div>
            </details>
          )}
          {error !== null && <div style={ERROR} role="alert">{error}</div>}
          <div style={ACTIONS}>
            <button type="button" style={SECONDARY} onClick={onClose}>{t('cancel')}</button>
            <button type="submit" style={PRIMARY} disabled={busy}>
              {busy ? t('running') : t('run')}
            </button>
          </div>
        </form>

        {result !== null && (
          <div style={RESULT} data-testid="frozen-function-result">
            <div style={RESULT_HEADER}>
              <strong>{t('resultTitle')}</strong>
              {statusText() !== null && <span style={RESULT_STATUS}>{statusText()}</span>}
            </div>
            <pre style={PRE}>{JSON.stringify(result, null, 2)}</pre>
          </div>
        )}
      </div>
    </Modal>
  )
}

const CARD: CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 12, boxSizing: 'border-box',
  width: '100%', padding: 16, overflow: 'auto',
}
const HEADER: CSSProperties = { display: 'flex', alignItems: 'center', gap: 10 }
const ICON: CSSProperties = { display: 'block', flex: 'none', borderRadius: 9 }
const TITLE: CSSProperties = { fontSize: 15, fontWeight: 500, lineHeight: '20px' }
const SUBTITLE: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 6, marginTop: 2, fontSize: 11,
  color: 'var(--dsw-alias-label-tertiary, #667085)',
}
const SCOPE_PUBLIC: CSSProperties = {
  padding: '0 5px', borderRadius: 4, fontSize: 11,
  background: 'var(--dsw-alias-state-business-bg, #e8f1ff)',
  color: 'var(--dsw-alias-state-business-primary, #1d5fd0)',
}
const SCOPE_PRIVATE: CSSProperties = {
  padding: '0 5px', borderRadius: 4, fontSize: 11,
  background: 'var(--dsw-alias-bg-layer-2, #eef1f4)',
  color: 'var(--dsw-alias-label-secondary, #475467)',
}
const ICON_BUTTON: CSSProperties = {
  flex: 'none', width: 28, height: 28, border: 'none', borderRadius: 6,
  background: 'transparent', color: 'inherit', fontSize: 20, lineHeight: '24px', cursor: 'pointer',
}
const ANSWERS: CSSProperties = {
  fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, #475467)',
}
const INFO: CSSProperties = {
  display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '8px 10px', borderRadius: 8,
  fontSize: 12, lineHeight: '18px', background: 'var(--dsw-alias-state-business-bg, #e8f1ff)',
  color: 'var(--dsw-alias-state-business-primary, #1d5fd0)',
}
const WARN: CSSProperties = {
  padding: '8px 10px', borderRadius: 8, fontSize: 12, lineHeight: '18px',
  background: 'var(--dsw-alias-state-warn-bg, #fff5e5)',
  color: 'var(--dsw-alias-state-warn-primary, #9a5b00)',
}
const HINT: CSSProperties = {
  padding: '6px 10px', borderRadius: 8, fontSize: 12, lineHeight: '18px',
  background: 'var(--dsw-alias-bg-layer-2, #f4f6f8)',
  color: 'var(--dsw-alias-label-secondary, #475467)',
}
const LIST: CSSProperties = { margin: '4px 0 0', paddingLeft: 18 }
const FORM: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 10 }
const FIELD: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 3 }
const FIELD_LABEL: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 500,
}
const REQUIRED: CSSProperties = { fontSize: 10, fontWeight: 500, color: '#c0392b' }
const KIND: CSSProperties = {
  fontSize: 10, fontWeight: 400, color: 'var(--dsw-alias-label-tertiary, #667085)',
}
const FIELD_MEANS: CSSProperties = {
  fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-secondary, #475467)',
}
const FIELD_HINT: CSSProperties = {
  fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary, #667085)',
}
const CONTROL: CSSProperties = {
  boxSizing: 'border-box', width: '100%', padding: '6px 8px', borderRadius: 6,
  border: '1px solid var(--dsw-alias-border-l2, #d0d7de)', fontSize: 12,
  background: 'var(--dsw-alias-bg-base, #ffffff)',
  color: 'var(--dsw-alias-label-primary, #1f2328)',
}
const DETAILS: CSSProperties = { fontSize: 12 }
const SUMMARY: CSSProperties = {
  cursor: 'pointer', fontSize: 12, color: 'var(--dsw-alias-label-secondary, #475467)',
}
const ERROR: CSSProperties = {
  padding: '6px 8px', borderRadius: 6, fontSize: 12, whiteSpace: 'pre-wrap',
  background: 'var(--dsw-alias-state-error-bg, #fdecec)',
  color: 'var(--dsw-alias-state-error-primary, #b42318)',
}
const ACTIONS: CSSProperties = { display: 'flex', justifyContent: 'flex-end', gap: 8 }
const PRIMARY: CSSProperties = {
  padding: '6px 12px', borderRadius: 6, border: 'none', cursor: 'pointer', fontSize: 12,
  background: 'var(--dsw-alias-brand-primary, #1d5fd0)', color: '#ffffff',
}
const SECONDARY: CSSProperties = {
  padding: '6px 12px', borderRadius: 6, cursor: 'pointer', fontSize: 12,
  border: '1px solid var(--dsw-alias-border-l2, #d0d7de)', background: 'transparent',
  color: 'var(--dsw-alias-brand-primary, #1d5fd0)',
}
const RESULT: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 6 }
const RESULT_HEADER: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12,
}
const RESULT_STATUS: CSSProperties = {
  color: 'var(--dsw-alias-state-warn-primary, #9a5b00)',
}
const PRE: CSSProperties = {
  margin: 0, padding: 10, maxHeight: 240, overflow: 'auto', borderRadius: 8,
  fontSize: 11, lineHeight: '16px', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
  background: 'var(--dsw-alias-bg-layer-2, #f4f6f8)',
  border: '1px solid var(--dsw-alias-border-l1, #e4e7ec)',
}
