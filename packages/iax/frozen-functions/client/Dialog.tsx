import { useEffect, useId, useRef, useState, type ChangeEvent, type CSSProperties, type ReactElement } from 'react'
import { Button, Checkbox, Modal, StateDot, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { buildArguments, columnsFor, initialValues, pathPickerKind, stringifyValue, type FieldIssue } from './format'
import type {
  AssistantDraftActions, FrozenFunctionInputDeclaration, FrozenFunctionItem, FrozenFunctionOutputFile,
  FrozenFunctionResultNotice, FrozenFunctionRuntime, Translate,
} from './types'

/** The browser route that runs one function; relative so a subpath deployment works. */
export const RUN_ROUTE = 'iax-functions/run'

/** The browser route that infers parameter defaults from the session context. */
export const SUGGEST_ROUTE = 'iax-functions/suggest'

export interface FrozenFunctionDialogProps {
  readonly item: FrozenFunctionItem
  readonly sessionId?: string | undefined
  readonly workspace?: string
  readonly canUseComposer: boolean
  /** Current composer draft, preserved when the assistant prompt is added. */
  readonly draft?: string
  readonly t: Translate
  readonly inputActions?: AssistantDraftActions
  /** Opens the host/desktop directory chooser; returns the chosen path or null. */
  readonly pickDirectory?: () => Promise<string | null>
  readonly onClose: () => void
  /** Displays the completed result and closes the parameter form. */
  readonly onCompleted: (notice: FrozenFunctionResultNotice) => void
}

/** Run dialog props the launcher supplies; locale, close, picker and result callbacks stay with the plugin root. */
export type FrozenFunctionRunRequest = Omit<
  FrozenFunctionDialogProps, 't' | 'onClose' | 'onCompleted' | 'pickDirectory'
>

const DIALOG_CSS = `
.iax-frozen-function-dialog[role="dialog"] { width: min(520px, 100%); max-height: 100%; gap: 0; padding: 0; }
.iax-frozen-function-dialog--2[role="dialog"] { width: min(760px, 100%); }
.iax-frozen-function-dialog--3[role="dialog"] { width: min(1040px, 100%); }
.iax-frozen-function-content { min-height: 0; overflow: auto; }
.iax-frozen-function-close:hover { background: var(--dsw-alias-interactive-bg-hover); }
.iax-frozen-function-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px 16px; align-items: start; }
.iax-frozen-function-grid--2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.iax-frozen-function-grid--3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.iax-frozen-function-optional-grid { margin-top: 8px; }
@media (max-width: 720px) {
  .iax-frozen-function-dialog--2[role="dialog"], .iax-frozen-function-dialog--3[role="dialog"] { width: min(520px, 100%); }
  .iax-frozen-function-grid--2, .iax-frozen-function-grid--3 { grid-template-columns: minmax(0, 1fr); }
}
`

function dialogClass(columns: number): string {
  return columns === 1
    ? 'iax-frozen-function-dialog'
    : `iax-frozen-function-dialog iax-frozen-function-dialog--${String(columns)}`
}

function gridClass(columns: number): string {
  return columns === 1
    ? 'iax-frozen-function-grid'
    : `iax-frozen-function-grid iax-frozen-function-grid--${String(columns)}`
}

function issueText(issues: readonly FieldIssue[], t: Translate): string {
  const required = issues.filter(issue => issue.reason === 'required').map(issue => issue.name)
  const invalid = issues.filter(issue => issue.reason !== 'required').map(issue => issue.name)
  const lines: string[] = []
  if (required.length > 0) lines.push(t('fillRequired', { names: required.join(', ') }))
  if (invalid.length > 0) lines.push(t('invalidFields', { names: invalid.join(', ') }))
  return lines.join('\n')
}

function resultFiles(body: Record<string, unknown>): FrozenFunctionOutputFile[] {
  if (!Array.isArray(body.files)) return []
  const files: FrozenFunctionOutputFile[] = []
  for (const item of body.files) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (typeof record.path !== 'string' || record.path === '') continue
    files.push({
      path: record.path,
      ...(typeof record.relative === 'string' && record.relative !== '' ? { relative: record.relative } : {}),
      ...(typeof record.role === 'string' && record.role !== '' ? { role: record.role } : {}),
    })
  }
  return files
}

function resultError(body: Record<string, unknown>, t: Translate): string {
  if (body.needs_input === true) {
    const missing = Array.isArray(body.missing) ? body.missing.map(String) : []
    return t('needsInput', { names: missing.join(', ') })
  }
  const refused = typeof body.refused === 'string'
    ? body.refused
    : String(body.error ?? body.stderr ?? t('invalidResponse'))
  return t('refused', { reason: refused })
}

function fieldHints(declaration: FrozenFunctionInputDeclaration, t: Translate): string {
  const parts: string[] = []
  if (declaration.means !== undefined && declaration.means !== '') parts.push(declaration.means)
  if (declaration.why_not_inferred !== undefined && declaration.why_not_inferred !== '') {
    parts.push(t('whyNotInferred', { reason: declaration.why_not_inferred }))
  }
  if (declaration.note !== undefined && declaration.note !== '') parts.push(declaration.note)
  const choices = declaration.choices ?? []
  if (choices.length > 0 && declaration.kind !== 'enum' && declaration.kind !== 'boolean' && declaration.kind !== 'list') {
    parts.push(t('choicesHint', { choices: choices.join(', ') }))
  }
  if (declaration.refused_when !== undefined && declaration.refused_when !== '') {
    parts.push(t('refusedWhen', { reason: declaration.refused_when }))
  }
  return parts.join('\n')
}

interface HostPathBridge {
  pathFor(file: File): string
}

function Field({
  declaration, value, onChange, disabled, t, pickDirectory,
}: {
  readonly declaration: FrozenFunctionInputDeclaration
  readonly value: string
  readonly onChange: (value: string) => void
  readonly disabled: boolean
  readonly t: Translate
  readonly pickDirectory?: () => Promise<string | null>
}) {
  const id = useId()
  const fileInput = useRef<HTMLInputElement | null>(null)
  const choices = declaration.choices ?? []
  const isGroup = (declaration.kind === 'boolean' && declaration.required === true)
    || (declaration.kind === 'list' && choices.length > 0)
  let control

  if (declaration.kind === 'boolean' && declaration.required !== true) {
    control = (
      <select id={id} style={CONTROL} value={value} disabled={disabled}
        onChange={(event) => { onChange(event.target.value) }}>
        <option value="">—</option>
        <option value="true">{t('yes')}</option>
        <option value="false">{t('no')}</option>
      </select>
    )
  } else if (declaration.kind === 'boolean') {
    const checked = value === 'true'
    control = (
      <div style={CHECK_ROW}>
        <Checkbox
          checked={checked}
          disabled={disabled}
          label={checked ? t('yes') : t('no')}
          onChange={(next) => { onChange(next ? 'true' : 'false') }}
        />
      </div>
    )
  } else if (declaration.kind === 'list' && choices.length > 0) {
    const selected = new Set(value.split(',').map(item => item.trim()).filter(Boolean))
    control = (
      <div style={CHECK_GROUP} role="group" aria-label={declaration.name}>
        {choices.map(choice => (
          <Checkbox
            key={choice}
            checked={selected.has(choice)}
            disabled={disabled}
            label={choice}
            onChange={(next) => {
              const updated = new Set(selected)
              if (next) updated.add(choice)
              else updated.delete(choice)
              onChange(choices.filter(entry => updated.has(entry)).join(', '))
            }}
          />
        ))}
      </div>
    )
  } else if (declaration.kind === 'enum') {
    const options = [
      { value: '', label: '—' },
      ...choices.map(choice => ({ value: choice, label: choice })),
    ]
    control = (
      <select id={id} style={CONTROL} value={value} disabled={disabled}
        onChange={(event) => { onChange(event.target.value) }}>
        {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    )
  } else if (declaration.kind === 'path') {
    const wantsDirectory = pathPickerKind(declaration) === 'directory'
    const chooseFile = (): void => { fileInput.current?.click() }
    const onFile = (event: ChangeEvent<HTMLInputElement>): void => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      if (file === undefined) return
      let path = ''
      const bridge = (globalThis as typeof globalThis & {
        __DSH_HOST_PATHS__?: Partial<HostPathBridge>
      }).__DSH_HOST_PATHS__
      try {
        path = bridge?.pathFor?.(file) ?? ''
      } catch (_bridgeFailure) {
        path = ''
      }
      if (path === '') path = (file as File & { path?: string }).path ?? file.name
      if (path !== '') onChange(path)
    }
    const chooseDirectory = (): void => {
      if (pickDirectory === undefined) return
      void pickDirectory()
        .then((path) => { if (path !== null && path !== '') onChange(path) })
        .catch(() => undefined)
    }
    control = (
      <div style={PATH_ROW}>
        <input id={id} style={PATH_INPUT} type="text" value={value} disabled={disabled}
          placeholder={declaration.means}
          onChange={(event) => { onChange(event.target.value) }} />
        {wantsDirectory ? (
          <Button type="button" variant="outline" size="sm" disabled={disabled}
            aria-label={`${t('pickFolder')} ${declaration.name}`} onClick={chooseDirectory}>
            {t('pickFolder')}
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" size="sm" disabled={disabled}
              aria-label={`${t('pickFile')} ${declaration.name}`} onClick={chooseFile}>
              {t('pickFile')}
            </Button>
            <input ref={fileInput} type="file" style={HIDDEN_FILE} disabled={disabled} tabIndex={-1} onChange={onFile} />
          </>
        )}
      </div>
    )
  } else if (declaration.kind === 'number') {
    control = (
      <input
        id={id}
        style={CONTROL}
        type="number"
        step="any"
        value={value}
        disabled={disabled}
        placeholder={declaration.means}
        onChange={(event) => { onChange(event.target.value) }}
      />
    )
  } else if (declaration.kind === 'list') {
    control = (
      <input
        id={id}
        style={CONTROL}
        type="text"
        value={value}
        disabled={disabled}
        placeholder={t('listPlaceholder')}
        onChange={(event) => { onChange(event.target.value) }}
      />
    )
  } else {
    control = (
      <input
        id={id}
        style={CONTROL}
        type="text"
        value={value}
        disabled={disabled}
        placeholder={declaration.means}
        onChange={(event) => { onChange(event.target.value) }}
      />
    )
  }

  const hints = fieldHints(declaration, t)
  const label = (
    <label htmlFor={isGroup ? undefined : id} style={hints === '' ? FIELD_LABEL : FIELD_LABEL_HELP}>
      <span>{declaration.name}</span>
      {declaration.required === true && <span style={REQUIRED}>{t('requiredMark')}</span>}
    </label>
  )
  return (
    <div style={FIELD}>
      {hints === ''
        ? label
        : (
          <Tooltip label={hints} side="top" delayMs={200} portal maxWidth={320} openOnClick>
            {label}
          </Tooltip>
        )}
      {control}
    </div>
  )
}

/**
 * Parameter form for one function. Rendered into a body portal so the
 * composer's stacking context cannot clip it. A completed run closes the
 * dialog and leaves its result in the conversation or the launcher notice.
 * @param props - the function, runtime facts, session id, locale and callbacks.
 * @returns the dialog element tree.
 */
export function FrozenFunctionDialog(props: FrozenFunctionDialogProps): ReactElement | null {
  const {
    item, sessionId, canUseComposer, draft = '', t, inputActions, pickDirectory, onClose, onCompleted,
  } = props
  const requestRef = useRef<AbortController | null>(null)
  const touchedRef = useRef(new Set<string>())
  const formId = useId()
  const [values, setValues] = useState<Record<string, string>>(() => initialValues(item))
  const [busy, setBusy] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [runtime, setRuntime] = useState<FrozenFunctionRuntime | null>(null)
  const [suggesting, setSuggesting] = useState(false)
  const runtimeKnown = sessionId !== undefined && canUseComposer
  const assistanceAvailable = runtime?.aiAvailable === true && inputActions !== undefined

  useEffect(() => () => { requestRef.current?.abort() }, [])
  useEffect(() => {
    if (sessionId === undefined || !runtimeKnown) return
    const controller = new AbortController()
    void fetch(`iax-functions/runtime?sessionId=${encodeURIComponent(sessionId)}`, { signal: controller.signal })
      .then(async response => response.ok ? await response.json() as FrozenFunctionRuntime : null)
      .then((value) => {
        if (!controller.signal.aborted) setRuntime(value ?? { aiAvailable: false, mode: 'offline' })
      })
      .catch((_failure) => {
        if (!controller.signal.aborted) setRuntime({ aiAvailable: false, mode: 'offline' })
      })
    return () => { controller.abort() }
  }, [runtimeKnown, sessionId])
  useEffect(() => {
    if (sessionId === undefined) return
    const controller = new AbortController()
    setSuggesting(true)
    const declarations = new Map([...item.inputs.required, ...item.inputs.optional]
      .map(declaration => [declaration.name, declaration]))
    const frozen = item.frozenParameters ?? {}
    void fetch(SUGGEST_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sessionId, id: item.id, ...(draft === '' ? {} : { draft }) }),
      signal: controller.signal,
    })
      .then(async response => response.ok
        ? await response.json() as { readonly values?: Record<string, unknown> } | null
        : null)
      .then((body) => {
        if (controller.signal.aborted || body?.values === undefined || body.values === null
            || typeof body.values !== 'object' || Array.isArray(body.values)) return
        const inferred: Record<string, string> = {}
        for (const [name, raw] of Object.entries(body.values)) {
          if (!declarations.has(name) || Object.hasOwn(frozen, name) || touchedRef.current.has(name)) continue
          if (raw === null || raw === undefined) continue
          inferred[name] = stringifyValue(raw)
        }
        if (Object.keys(inferred).length > 0) {
          setValues(current => ({ ...current, ...inferred }))
        }
      })
      .catch(() => undefined)
      .finally(() => { if (!controller.signal.aborted) setSuggesting(false) })
    return () => { controller.abort() }
  }, [item, sessionId, draft])
  useEffect(() => {
    if (!busy) return
    const started = Date.now()
    setElapsed(0)
    const timer = setInterval(() => {
      setElapsed(Math.floor((Date.now() - started) / 1000))
    }, 1000)
    return () => { clearInterval(timer) }
  }, [busy])

  if (typeof document === 'undefined') return null

  const defects = item.offline?.defectsWithoutLlm ?? []
  const optional = item.inputs.optional
  const columns = columnsFor(item.inputs.required.length + optional.length)
  const offline = !runtimeKnown || (runtime !== null && runtime.aiAvailable !== true)
  const iconUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(item.iconSvg)}`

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
    const summary = t('runSummary', { title: item.title })
    let closed = false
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
      if (body.ok === true) {
        requestRef.current = null
        onCompleted({
          ...(props.workspace === undefined ? {} : { workspace: props.workspace }),
          title: item.title,
          summary,
          text: JSON.stringify(body, null, 2),
          iconSvg: item.iconSvg,
          files: resultFiles(body),
        })
        closed = true
        return
      }
      setError(resultError(body, t))
    } catch (failure) {
      if (controller.signal.aborted) return
      setError(t('runFailed', { reason: failure instanceof Error ? failure.message : String(failure) }))
    } finally {
      if (requestRef.current === controller) requestRef.current = null
      if (!closed && !controller.signal.aborted) setBusy(false)
    }
  }

  const addToAssistant = (): void => {
    if (inputActions === undefined) return
    const built = buildArguments(item.inputs, values, item.frozenParameters)
    const invalid = built.issues.filter(issue => issue.reason !== 'required')
    if (invalid.length > 0) { setError(issueText(invalid, t)); return }
    const prompt = t('aiPrompt', { id: item.id, arguments: JSON.stringify(built.arguments) })
    const end = inputActions.captureInsertion()
    const text = draft === '' ? prompt : `\n${prompt}\n`
    if (!inputActions.insertText(text, { ...end, start: end.end })) { setError(t('draftUnavailable')); return }
    onClose()
  }

  const change = (name: string, value: string): void => {
    touchedRef.current.add(name)
    setValues(current => ({ ...current, [name]: value }))
  }

  const footer = (
    <div style={FOOTER}>
      <div style={STATUS} role="status" aria-live="polite">
        {busy && (
          <>
            <StateDot state="ongoing" size={14} />
            <span>{t('runningElapsed', { seconds: elapsed })}</span>
            <span style={STATUS_HINT}>{t('runningHint')}</span>
          </>
        )}
        {!busy && suggesting && (
          <>
            <StateDot state="ongoing" size={14} />
            <span>{t('inferring')}</span>
          </>
        )}
      </div>
      <div style={ACTIONS}>
        {assistanceAvailable && (
          <Tooltip label={t('aiNotice')} side="top" delayMs={200} portal maxWidth={360} disabled={busy}>
            <Button variant="ghost" size="md" disabled={busy} onClick={addToAssistant}>
              {t('aiInfer')}
            </Button>
          </Tooltip>
        )}
        <Button variant="outline" size="md" onClick={onClose}>{t('cancel')}</Button>
        <Button variant="primary" size="md" type="submit" form={formId} disabled={busy}>
          {busy ? t('running') : t('run')}
        </Button>
      </div>
    </div>
  )

  return (
    <>
      <style>{DIALOG_CSS}</style>
      <Modal
        open
        headless
        title={item.title}
        onClose={onClose}
        className={dialogClass(columns)}
      >
        <div style={SHELL}>
          <div style={HEADER}>
            <Tooltip label={item.answers} side="bottom" delayMs={200} portal maxWidth={360} disabled={item.answers === ''}>
              <div style={item.answers === '' ? TITLE_GROUP : TITLE_GROUP_HELP}
                tabIndex={item.answers === '' ? undefined : 0}>
                <img src={iconUrl} width={28} height={28} alt="" style={TITLE_ICON} />
                <h2 style={TITLE}>{item.title}</h2>
              </div>
            </Tooltip>
            <button type="button" className="iax-frozen-function-close" style={CLOSE_BUTTON}
              aria-label={t('close')} onClick={onClose}>×</button>
          </div>
          <div className="iax-frozen-function-content" style={SCROLL}>
            <div style={BODY}>
              {offline && (
                <div style={NOTICE} role="status">
                  {t(sessionId === undefined ? 'noSessionNotice' : 'offlineNotice')}
                </div>
              )}
              {defects.length > 0 && (
                <details style={DETAILS}>
                  <summary style={SUMMARY}>{t('defectsTitle')} ({defects.length})</summary>
                  <ul style={LIST}>
                    {defects.map(defect => <li key={defect}>{defect}</li>)}
                  </ul>
                </details>
              )}
              <form id={formId} style={FORM} onSubmit={(event) => { event.preventDefault(); void submit() }}>
                {item.inputs.required.length > 0 && (
                  <div className={gridClass(columns)}>
                    {item.inputs.required.map(declaration => (
                      <Field
                        key={declaration.name}
                        declaration={declaration}
                        value={values[declaration.name] ?? ''}
                        onChange={(value) => { change(declaration.name, value) }}
                        disabled={busy}
                        t={t}
                        {...(pickDirectory === undefined ? {} : { pickDirectory })}
                      />
                    ))}
                  </div>
                )}
                {optional.length > 0 && (
                  <details style={DETAILS}>
                    <summary style={SUMMARY}>{t('optionalSection', { count: optional.length })}</summary>
                    <div className={`${gridClass(columns)} iax-frozen-function-optional-grid`}>
                      {optional.map(declaration => (
                        <Field
                          key={declaration.name}
                          declaration={declaration}
                          value={values[declaration.name] ?? ''}
                          onChange={(value) => { change(declaration.name, value) }}
                          disabled={busy}
                          t={t}
                          {...(pickDirectory === undefined ? {} : { pickDirectory })}
                        />
                      ))}
                    </div>
                  </details>
                )}
                {error !== null && <div style={ERROR} role="alert">{error}</div>}
              </form>
            </div>
          </div>
          {footer}
        </div>
      </Modal>
    </>
  )
}

const SHELL: CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 12, boxSizing: 'border-box',
  minWidth: 0, minHeight: 0, maxHeight: '100%', padding: '20px 24px 18px',
}
const SCROLL: CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 10, flex: '1 1 auto', minHeight: 0, overflow: 'auto',
}
const HEADER: CSSProperties = { display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }
const TITLE_GROUP: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 auto', minWidth: 0 }
const TITLE_GROUP_HELP: CSSProperties = { ...TITLE_GROUP, cursor: 'help' }
const TITLE_ICON: CSSProperties = { display: 'block', flex: 'none', borderRadius: 7 }
const TITLE: CSSProperties = {
  margin: 0, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  fontSize: 16, lineHeight: '24px', fontWeight: 500,
  color: 'var(--dsw-alias-label-primary, #1f2328)',
}
const CLOSE_BUTTON: CSSProperties = {
  flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  width: 28, height: 28, padding: 0, border: 'none', borderRadius: 6,
  background: 'transparent', color: 'var(--dsw-alias-label-secondary, #475467)',
  fontSize: 20, lineHeight: '24px', cursor: 'pointer',
}
const BODY: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }
const NOTICE: CSSProperties = {
  padding: '6px 10px', borderRadius: 8, fontSize: 12, lineHeight: '18px',
  background: 'var(--dsw-alias-state-warn-tertiary, #fef5e7)',
  color: 'var(--dsw-alias-state-warn-primary, #9a5b00)',
}
const DETAILS: CSSProperties = { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #475467)' }
const SUMMARY: CSSProperties = { cursor: 'pointer', fontSize: 12 }
const LIST: CSSProperties = { margin: '4px 0 0', paddingLeft: 18 }
const FORM: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }
const FIELD: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }
const FIELD_LABEL: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 500,
  color: 'var(--dsw-alias-label-primary, #1f2328)',
}
const FIELD_LABEL_HELP: CSSProperties = { ...FIELD_LABEL, cursor: 'help' }
const REQUIRED: CSSProperties = { fontSize: 10, fontWeight: 500, color: 'var(--dsw-alias-state-error-primary, #b42318)' }
const CONTROL: CSSProperties = {
  boxSizing: 'border-box', width: '100%', minWidth: 0, padding: '6px 8px', borderRadius: 6,
  border: '1px solid var(--dsw-alias-border-l2, #d0d7de)', fontSize: 12,
  background: 'var(--dsw-alias-bg-base, #ffffff)',
  color: 'var(--dsw-alias-label-primary, #1f2328)',
}
const PATH_ROW: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0 }
const PATH_INPUT: CSSProperties = { ...CONTROL, flex: '1 1 160px', width: 'auto' }
const HIDDEN_FILE: CSSProperties = { display: 'none' }
const CHECK_ROW: CSSProperties = { display: 'flex', alignItems: 'center', minHeight: 28 }
const CHECK_GROUP: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: '4px 12px', alignItems: 'center' }
const ERROR: CSSProperties = {
  padding: '6px 8px', borderRadius: 6, fontSize: 12, whiteSpace: 'pre-wrap',
  background: 'var(--dsw-alias-file-diff-deleted-bg, #fdecec)',
  color: 'var(--dsw-alias-state-error-primary, #b42318)',
}
const FOOTER: CSSProperties = {
  display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, width: '100%', minWidth: 0,
}
const STATUS: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 auto', minWidth: 0,
  fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, #475467)',
}
const STATUS_HINT: CSSProperties = { color: 'var(--dsw-alias-label-tertiary, #667085)' }
const ACTIONS: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flex: 'none', marginLeft: 'auto' }
