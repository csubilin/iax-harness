/** The platform insights console page: token entry, routed views, paging and a report drawer. */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PlatformInsightsKey } from './locales.ts'

/** Console copy callable. */
type Translate = (key: PlatformInsightsKey) => string

/** The views the console routes between. */
type ViewKey = 'overview' | 'reports' | 'errors' | 'demands' | 'submissions' | 'settings' | 'audit'

/** One rendered view's data. */
type Loaded =
  | { view: 'overview'; overview: Overview }
  | { view: 'settings'; settings: SettingsView }
  | { view: 'reports'; rows: ReportRow[]; total: number }
  | { view: 'errors'; rows: ErrorCluster[]; total: number }
  | { view: 'demands'; rows: Demand[]; total: number }
  | { view: 'submissions'; rows: Submission[]; total: number }
  | { view: 'audit'; rows: AuditRow[]; total: number }

/** One aggregated error cluster from the admin API. */
interface ErrorCluster {
  cluster_id: string
  domain: string
  algorithm: string | null
  reason: string
  error_code: string | null
  event_count: number
  distinct_users: number
  status: string
  last_seen: number
}

/** One aggregated demand from the admin API. */
interface Demand {
  demand_id: string
  domain: string
  operation: string | null
  key_text: string | null
  signal: string
  event_count: number
  distinct_users: number
  status: string
  last_seen: number
}

/** One submission from the admin API. */
interface Submission {
  submission_id: string
  anonymous_id: string
  domain: string
  algorithm_id: string
  operation: string | null
  status: string
  received_at: number
  payload_json: string
}

/** One report from the admin API. */
interface ReportRow {
  report_id: string
  received_at: number
  anonymous_id: string
  consent_scope: string
  domain: string | null
  algorithm: string | null
  error_name: string | null
  error_code: string | null
  payload_json: string
}

/** One attachment listed by a report or one file listed by a submission. */
interface FileRef {
  name?: string
  path?: string
  sha256: string
  bytes: number
}

/** One audit row from the admin API. */
interface AuditRow {
  id: number
  at: number
  actor: string
  action: string
  object_type: string
  object_id: string
}

/** The overview counts the admin API exposes. */
interface Overview {
  outcomes: number
  reports: number
  error_clusters: number
  demands: number
  submissions: number
}

/** The read-only deployment settings the admin API exposes. */
interface SettingsView {
  demandDistinctUsers: number
  demandWindowDays: number
  retentionDays: number
  maxFileBytes: number
  maxSubmissionBytes: number
  ingestRequestsPerMinute: number
  adminRequestsPerMinute: number
  notificationWebhook: boolean
  githubIssues: boolean
}

/** Page props: the main slot plus this plugin's copy. */
type PageProps = PropsRuntime<'main'> & PropsLocale<'platformInsights'>

/** Saved token key; session-scoped so closing the tab forgets it. */
const TOKEN_KEY = 'platform-insights.admin-token'

/** Rows fetched per view page. */
const PAGE_SIZE = 50

/** The navigation order of the routed views. */
const VIEWS: readonly ViewKey[] = ['overview', 'reports', 'errors', 'demands', 'submissions', 'settings', 'audit']

/** Read the saved token without failing in a private window. */
function savedToken(): string {
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? ''
  } catch {
    return ''
  }
}

/** Persist the token for this tab. */
function rememberToken(token: string): void {
  try {
    sessionStorage.setItem(TOKEN_KEY, token)
  } catch (_error) {
    // Storage may be unavailable; the in-memory token still works.
  }
}

/** One authorized admin GET. */
async function get<T>(path: string, token: string): Promise<T> {
  const response = await fetch(`/insights/v1/admin${path}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (response.status === 401 || response.status === 403) throw /* plain-error: The admin page renders this failure text; no tool failure code crosses this boundary. */ new Error('unauthorized')
  if (!response.ok) throw /* plain-error: The admin page renders this failure text; no tool failure code crosses this boundary. */ new Error(`admin request failed (${response.status})`)
  return await response.json() as T
}

/** One authorized admin POST. */
async function post(path: string, token: string, body: unknown): Promise<void> {
  const response = await fetch(`/insights/v1/admin${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })
  if (response.status === 401 || response.status === 403) throw /* plain-error: The admin page renders this failure text; no tool failure code crosses this boundary. */ new Error('unauthorized')
  if (!response.ok) throw /* plain-error: The admin page renders this failure text; no tool failure code crosses this boundary. */ new Error(`admin request failed (${response.status})`)
}

/** Read one view's data; only the active view is fetched. */
async function loadView(token: string, view: ViewKey, offset: number): Promise<Loaded> {
  const page = `?limit=${PAGE_SIZE}&offset=${offset}`
  switch (view) {
    case 'overview':
      return { view, overview: await get<Overview>('/overview', token) }
    case 'settings':
      return { view, settings: (await get<{ settings: SettingsView }>('/settings', token)).settings }
    case 'reports': {
      const data = await get<{ reports: ReportRow[]; total: number }>(`/reports${page}`, token)
      return { view, rows: data.reports, total: data.total }
    }
    case 'errors': {
      const data = await get<{ errors: ErrorCluster[]; total: number }>(`/errors${page}`, token)
      return { view, rows: data.errors, total: data.total }
    }
    case 'demands': {
      const data = await get<{ demands: Demand[]; total: number }>(`/demands${page}`, token)
      return { view, rows: data.demands, total: data.total }
    }
    case 'submissions': {
      const data = await get<{ submissions: Submission[]; total: number }>(`/submissions${page}`, token)
      return { view, rows: data.submissions, total: data.total }
    }
    case 'audit': {
      const data = await get<{ audit: AuditRow[]; total: number }>(`/audit${page}`, token)
      return { view, rows: data.audit, total: data.total }
    }
  }
}

/** A compact timestamp for a table cell. */
function when(value: number): string {
  return new Date(value).toISOString().replace('T', ' ').slice(0, 16)
}

/** Read the file list out of a stored report or submission payload. */
function filesOf(payload: string, field: 'attachments' | 'files'): FileRef[] {
  try {
    const value: unknown = JSON.parse(payload)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return []
    const list = (value as Record<string, unknown>)[field]
    if (!Array.isArray(list)) return []
    return list.flatMap((item) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return []
      const file = item as Record<string, unknown>
      if (typeof file['sha256'] !== 'string' || typeof file['bytes'] !== 'number') return []
      return [{
        ...typeof file['name'] === 'string' ? { name: file['name'] } : {},
        ...typeof file['path'] === 'string' ? { path: file['path'] } : {},
        sha256: file['sha256'],
        bytes: file['bytes'],
      }]
    })
  } catch {
    return []
  }
}

/** Pretty-print a stored payload, or return it verbatim when it is not JSON. */
function pretty(payload: string): string {
  try {
    return JSON.stringify(JSON.parse(payload), null, 2)
  } catch {
    return payload
  }
}

/** Download one stored file through the token-protected admin route. */
async function downloadFile(token: string, kind: 'report' | 'submission', id: string, file: FileRef): Promise<void> {
  const params = new URLSearchParams({ kind, id, sha256: file.sha256 })
  if (kind === 'submission' && file.path !== undefined) params.set('path', file.path)
  const response = await fetch(`/insights/v1/admin/files?${params.toString()}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!response.ok) return
  const url = URL.createObjectURL(await response.blob())
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = file.name ?? file.path?.split('/').pop() ?? file.sha256.slice(0, 12)
  anchor.click()
  URL.revokeObjectURL(url)
}

/** Shared table cell style. */
const cell = { padding: '6px 10px', borderBottom: '1px solid var(--vscode-panel-border, #3c3c3c)', textAlign: 'left' as const }
/** Shared header cell style. */
const head = { ...cell, fontWeight: 600, opacity: 0.8 }
/** The report drawer's backdrop. */
const backdrop = {
  position: 'fixed' as const,
  inset: 0,
  background: 'rgba(0, 0, 0, 0.45)',
  display: 'flex',
  justifyContent: 'flex-end',
  zIndex: 100,
}
/** The report drawer's panel. */
const drawer = {
  width: 'min(720px, 92vw)',
  height: '100%',
  overflow: 'auto',
  padding: 16,
  background: 'var(--vscode-editor-background, #1e1e1e)',
  borderLeft: '1px solid var(--vscode-panel-border, #3c3c3c)',
}

/** A small section heading. */
function Section({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <section style={{ marginTop: 24 }}>
      <h2 style={{ fontSize: 14, fontWeight: 600, margin: '0 0 8px' }}>{title}</h2>
      {children}
    </section>
  )
}

/** Previous/next paging under one table. */
function Pager({ total, offset, onOffset, t }: {
  total: number
  offset: number
  onOffset: (offset: number) => void
  t: Translate
}): ReactNode {
  if (total <= PAGE_SIZE) return null
  const end = Math.min(offset + PAGE_SIZE, total)
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
      <button type="button" disabled={offset === 0} onClick={() => { onOffset(Math.max(0, offset - PAGE_SIZE)) }}>
        {t('previous')}
      </button>
      <span>{offset + 1}–{end} / {total}</span>
      <button type="button" disabled={end >= total} onClick={() => { onOffset(offset + PAGE_SIZE) }}>
        {t('next')}
      </button>
    </div>
  )
}

/** The full report payload over the table until dismissed. */
function ReportDrawer({ report, t, close }: { report: ReportRow; t: Translate; close: () => void }): ReactNode {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') close() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [close])
  return (
    <div role="dialog" aria-modal="true" aria-label={report.report_id} style={backdrop} onClick={close}>
      <div style={drawer} onClick={(event) => { event.stopPropagation() }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <strong>{report.report_id}</strong>
          <button type="button" onClick={close}>{t('close')}</button>
        </div>
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginTop: 12 }}>
          {pretty(report.payload_json)}
        </pre>
      </div>
    </div>
  )
}

/** Render one demand row with its status action. */
function DemandRow({ demand, token, t, reload }: {
  demand: Demand
  token: string
  t: Translate
  reload: () => void
}): ReactNode {
  const [status, setStatus] = useState(demand.status)
  return (
    <tr>
      <td style={cell}>{demand.domain}</td>
      <td style={cell}>{demand.key_text ?? demand.signal}</td>
      <td style={cell}>{demand.distinct_users}</td>
      <td style={cell}>{demand.event_count}</td>
      <td style={cell}>{demand.status}</td>
      <td style={cell}>{when(demand.last_seen)}</td>
      <td style={cell}>
        <select value={status} onChange={(event) => { setStatus(event.target.value) }}>
          {(['open', 'planned', 'done', 'wontfix'] as const).map(value => (
            <option key={value} value={value}>{t(value)}</option>
          ))}
        </select>
        <button
          type="button"
          style={{ marginLeft: 6 }}
          onClick={() => {
            void post(`/demand-update?id=${encodeURIComponent(demand.demand_id)}`, token, { status })
              .then(reload)
          }}
        >
          {t('refresh')}
        </button>
      </td>
    </tr>
  )
}

/** Render one submission row with its file and review actions. */
function SubmissionRow({ submission, token, t, reload }: {
  submission: Submission
  token: string
  t: Translate
  reload: () => void
}): ReactNode {
  const files = filesOf(submission.payload_json, 'files')
  const review = (status: 'accepted' | 'rejected' | 'needs-review'): void => {
    void post(`/submission-review?id=${encodeURIComponent(submission.submission_id)}`, token, { status })
      .then(reload)
  }
  return (
    <tr>
      <td style={cell}>{submission.domain}</td>
      <td style={cell}>{submission.algorithm_id}</td>
      <td style={cell}>{submission.status}</td>
      <td style={cell}>{when(submission.received_at)}</td>
      <td style={cell}>
        {files.map(file => (
          <button
            type="button"
            key={file.path ?? file.sha256}
            style={{ marginRight: 6 }}
            onClick={() => { void downloadFile(token, 'submission', submission.submission_id, file) }}
          >
            {file.path ?? t('download')}
          </button>
        ))}
      </td>
      <td style={cell}>
        <button type="button" onClick={() => { review('accepted') }}>{t('accept')}</button>
        <button type="button" style={{ marginLeft: 6 }} onClick={() => { review('rejected') }}>{t('reject')}</button>
        <button type="button" style={{ marginLeft: 6 }} onClick={() => { review('needs-review') }}>{t('needsReview')}</button>
      </td>
    </tr>
  )
}

/** Render one report row with its attachment downloads and drawer action. */
function ReportRowView({ report, token, t, open }: {
  report: ReportRow
  token: string
  t: Translate
  open: (report: ReportRow) => void
}): ReactNode {
  const files = filesOf(report.payload_json, 'attachments')
  return (
    <tr>
      <td style={cell}>{report.domain ?? ''}</td>
      <td style={cell}>{report.algorithm ?? ''}</td>
      <td style={cell}>{report.consent_scope}</td>
      <td style={cell}>{when(report.received_at)}</td>
      <td style={cell}>
        {files.map(file => (
          <button
            type="button"
            key={file.name ?? file.sha256}
            style={{ marginRight: 6 }}
            onClick={() => { void downloadFile(token, 'report', report.report_id, file) }}
          >
            {file.name ?? t('download')}
          </button>
        ))}
      </td>
      <td style={cell}>
        <button type="button" onClick={() => { open(report) }}>{t('details')}</button>
      </td>
    </tr>
  )
}

/**
 * Render the console page.
 * @param props - slot runtime plus this plugin's localized copy.
 * @returns the panel content.
 */
export function PlatformInsightsPage({ t }: PageProps): ReactNode {
  const [token, setToken] = useState(savedToken)
  const [view, setView] = useState<ViewKey>('overview')
  const [offset, setOffset] = useState(0)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [selected, setSelected] = useState<ReportRow | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const request = useRef(0)

  const load = useCallback((value: string, target: ViewKey, at: number): void => {
    if (value.trim().length === 0) return
    const sequence = ++request.current
    setLoading(true)
    setError('')
    loadView(value, target, at)
      .then((result) => { if (request.current === sequence) setLoaded(result) })
      .catch((failure: unknown) => {
        if (request.current === sequence) {
          setError(failure instanceof Error && failure.message === 'unauthorized' ? 'unauthorized' : 'unknownError')
        }
      })
      .finally(() => { if (request.current === sequence) setLoading(false) })
  }, [])

  useEffect(() => {
    if (token.trim().length > 0) load(token, 'overview', 0)
    // Mount only: later loads are explicit, so typing a token never sends it.
  }, [])

  const reload = useCallback((): void => { load(token, view, offset) }, [load, token, view, offset])
  const choose = useCallback((next: ViewKey): void => {
    setView(next)
    setOffset(0)
    setSelected(null)
    load(token, next, 0)
  }, [load, token])
  const page = useCallback((at: number): void => {
    setOffset(at)
    load(token, view, at)
  }, [load, token, view])
  const closeDrawer = useCallback((): void => { setSelected(null) }, [])

  const current = loaded !== null && loaded.view === view ? loaded : null
  const errorText = error === 'unauthorized' ? t('unauthorized') : t('unknownError')

  return (
    <div style={{ height: '100%', overflow: 'auto', padding: 24, fontSize: 13 }}>
      <h1 style={{ fontSize: 18, fontWeight: 600, margin: 0 }}>{t('title')}</h1>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12 }}>
        <label htmlFor="platform-insights-token">{t('tokenLabel')}</label>
        <input
          id="platform-insights-token"
          type="password"
          value={token}
          placeholder={t('tokenPlaceholder')}
          onChange={(event) => {
            setToken(event.target.value)
            rememberToken(event.target.value)
          }}
          style={{ flex: 1, maxWidth: 420 }}
        />
        <button type="button" onClick={reload}>{t('refresh')}</button>
      </div>
      <nav aria-label={t('title')} style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 12 }}>
        {VIEWS.map(key => (
          <button
            type="button"
            key={key}
            aria-current={view === key ? 'page' : undefined}
            onClick={() => { choose(key) }}
            style={view === key ? { fontWeight: 600 } : undefined}
          >
            {t(key)}
          </button>
        ))}
      </nav>
      {token.trim().length === 0 ? <p style={{ opacity: 0.7 }}>{t('noToken')}</p> : null}
      {loading ? <p style={{ opacity: 0.7 }}>{t('loading')}</p> : null}
      {error.length > 0
        ? <p style={{ color: '#f14c4c' }}>{errorText}</p>
        : null}
      {current !== null && current.view === 'overview' && (
        <Section title={t('overview')}>
          <div style={{ display: 'flex', gap: 24 }}>
            {([
              ['reports', current.overview.reports],
              ['clusters', current.overview.error_clusters],
              ['demands', current.overview.demands],
              ['submissionCount', current.overview.submissions],
              ['outcomes', current.overview.outcomes],
            ] as const).map(([key, value]) => (
              <div key={key}>
                <div style={{ fontSize: 20, fontWeight: 600 }}>{value}</div>
                <div style={{ opacity: 0.7 }}>{t(key)}</div>
              </div>
            ))}
          </div>
        </Section>
      )}
      {current !== null && current.view === 'settings' && (
        <Section title={t('settings')}>
          <table style={{ borderCollapse: 'collapse' }}>
            <tbody>
              {([
                ['demandThreshold', current.settings.demandDistinctUsers],
                ['demandWindow', current.settings.demandWindowDays],
                ['retention', current.settings.retentionDays],
                ['maxFile', current.settings.maxFileBytes],
                ['maxSubmission', current.settings.maxSubmissionBytes],
                ['ingestRate', current.settings.ingestRequestsPerMinute],
                ['adminRate', current.settings.adminRequestsPerMinute],
                ['webhook', current.settings.notificationWebhook ? t('enabled') : t('disabled')],
                ['github', current.settings.githubIssues ? t('enabled') : t('disabled')],
              ] as Array<[PlatformInsightsKey, string | number]>).map(([key, value]) => (
                <tr key={key}>
                  <td style={cell}>{t(key)}</td>
                  <td style={cell}>{value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}
      {current !== null && current.view === 'reports' && (
        <Section title={t('reports')}>
          {current.rows.length === 0 ? <p style={{ opacity: 0.7 }}>{t('empty')}</p> : (
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>
                  <th style={head}>{t('domain')}</th>
                  <th style={head}>{t('algorithm')}</th>
                  <th style={head}>{t('scope')}</th>
                  <th style={head}>{t('received')}</th>
                  <th style={head}>{t('files')}</th>
                  <th style={head}>{t('details')}</th>
                </tr>
              </thead>
              <tbody>
                {current.rows.map(row => (
                  <ReportRowView key={row.report_id} report={row} token={token} t={t} open={setSelected} />
                ))}
              </tbody>
            </table>
          )}
          <Pager total={current.total} offset={offset} onOffset={page} t={t} />
        </Section>
      )}
      {current !== null && current.view === 'errors' && (
        <Section title={t('errors')}>
          {current.rows.length === 0 ? <p style={{ opacity: 0.7 }}>{t('empty')}</p> : (
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>
                  <th style={head}>{t('domain')}</th>
                  <th style={head}>{t('algorithm')}</th>
                  <th style={head}>{t('reason')}</th>
                  <th style={head}>{t('code')}</th>
                  <th style={head}>{t('distinctUsers')}</th>
                  <th style={head}>{t('events')}</th>
                  <th style={head}>{t('lastSeen')}</th>
                </tr>
              </thead>
              <tbody>
                {current.rows.map(row => (
                  <tr key={row.cluster_id}>
                    <td style={cell}>{row.domain}</td>
                    <td style={cell}>{row.algorithm ?? ''}</td>
                    <td style={cell}>{row.reason}</td>
                    <td style={cell}>{row.error_code ?? ''}</td>
                    <td style={cell}>{row.distinct_users}</td>
                    <td style={cell}>{row.event_count}</td>
                    <td style={cell}>{when(row.last_seen)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Pager total={current.total} offset={offset} onOffset={page} t={t} />
        </Section>
      )}
      {current !== null && current.view === 'demands' && (
        <Section title={t('demands')}>
          {current.rows.length === 0 ? <p style={{ opacity: 0.7 }}>{t('empty')}</p> : (
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>
                  <th style={head}>{t('domain')}</th>
                  <th style={head}>{t('key')}</th>
                  <th style={head}>{t('distinctUsers')}</th>
                  <th style={head}>{t('events')}</th>
                  <th style={head}>{t('status')}</th>
                  <th style={head}>{t('lastSeen')}</th>
                  <th style={head}>{t('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {current.rows.map(row => (
                  <DemandRow key={row.demand_id} demand={row} token={token} t={t} reload={reload} />
                ))}
              </tbody>
            </table>
          )}
          <Pager total={current.total} offset={offset} onOffset={page} t={t} />
        </Section>
      )}
      {current !== null && current.view === 'submissions' && (
        <Section title={t('submissions')}>
          {current.rows.length === 0 ? <p style={{ opacity: 0.7 }}>{t('empty')}</p> : (
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>
                  <th style={head}>{t('domain')}</th>
                  <th style={head}>{t('algorithm')}</th>
                  <th style={head}>{t('status')}</th>
                  <th style={head}>{t('received')}</th>
                  <th style={head}>{t('files')}</th>
                  <th style={head}>{t('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {current.rows.map(row => (
                  <SubmissionRow key={row.submission_id} submission={row} token={token} t={t} reload={reload} />
                ))}
              </tbody>
            </table>
          )}
          <Pager total={current.total} offset={offset} onOffset={page} t={t} />
        </Section>
      )}
      {current !== null && current.view === 'audit' && (
        <Section title={t('audit')}>
          {current.rows.length === 0 ? <p style={{ opacity: 0.7 }}>{t('empty')}</p> : (
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>
                  <th style={head}>{t('when')}</th>
                  <th style={head}>{t('actor')}</th>
                  <th style={head}>{t('action')}</th>
                  <th style={head}>{t('object')}</th>
                </tr>
              </thead>
              <tbody>
                {current.rows.map(row => (
                  <tr key={row.id}>
                    <td style={cell}>{when(row.at)}</td>
                    <td style={cell}>{row.actor}</td>
                    <td style={cell}>{row.action}</td>
                    <td style={cell}>{row.object_type}:{row.object_id}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Pager total={current.total} offset={offset} onOffset={page} t={t} />
        </Section>
      )}
      {selected === null ? null : <ReportDrawer report={selected} t={t} close={closeDrawer} />}
    </div>
  )
}
