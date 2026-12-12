// @vitest-environment jsdom
/** Console routing, paging, drawer, and unauthorized states over a stubbed admin API. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { PlatformInsightsPage } from '../src/client/PlatformInsightsPage.tsx'

/** The copy this test asserts on; any other key renders as itself. */
const COPY: Record<string, string> = {
  title: 'Platform insights',
  tokenLabel: 'Admin token',
  overview: 'Overview',
  reports: 'Reports',
  errors: 'Errors',
  demands: 'Demands',
  submissions: 'Submissions',
  settings: 'Settings',
  audit: 'Audit',
  details: 'Details',
  previous: 'Previous',
  next: 'Next',
  close: 'Close',
  loading: 'Loading…',
  empty: 'Nothing here yet.',
}

/** The page as this test drives it: only the copy seat is read. */
const Page = PlatformInsightsPage as unknown as (props: { t: (key: string) => string }) => ReactNode

/** Copy lookup shared by every render. */
const t = (key: string): string => COPY[key] ?? key

/** One stored report row. */
const report = {
  report_id: 'report-1',
  received_at: Date.UTC(2026, 0, 2),
  anonymous_id: 'user-a',
  consent_scope: 'minimal',
  domain: 'iac',
  algorithm: 'geometry.polygon.boolean',
  error_name: 'HarnessError',
  error_code: 'ALGORITHM_BRIDGE_FAILED',
  payload_json: JSON.stringify({ ok: false, note: 'boom' }),
}

/** A JSON response with the given body. */
function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response
}

/** Replace fetch with a URL-routing handler and record every requested URL. */
function stubFetch(handler: (url: string) => Response): string[] {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    let url: string
    if (typeof input === 'string') url = input
    else if (input instanceof URL) url = input.href
    else url = input.url
    calls.push(url)
    return handler(url)
  }))
  return calls
}

beforeEach(() => {
  sessionStorage.clear()
  sessionStorage.setItem('platform-insights.admin-token', 'token')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('PlatformInsightsPage', () => {
  it('routes between views, pages a list, and opens a report drawer', async () => {
    const calls = stubFetch((url) => {
      if (url === '/insights/v1/admin/overview') {
        return json({ outcomes: 1, reports: 1, error_clusters: 0, demands: 0, submissions: 0 })
      }
      if (url === '/insights/v1/admin/reports?limit=50&offset=0') return json({ total: 120, reports: [report] })
      if (url === '/insights/v1/admin/reports?limit=50&offset=50') {
        return json({ total: 120, reports: [{ ...report, report_id: 'report-2' }] })
      }
      throw new Error(`unexpected request ${url}`)
    })
    render(<Page t={t} />)
    await waitFor(() => { expect(calls).toContain('/insights/v1/admin/overview') })

    fireEvent.click(screen.getByRole('button', { name: 'Reports' }))
    await screen.findByText('geometry.polygon.boolean')
    expect(screen.getByText('1–50 / 120')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(calls).toContain('/insights/v1/admin/reports?limit=50&offset=50')
    })
    expect(screen.getByText('51–100 / 120')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText(/"note": "boom"/)).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('shows the unauthorized state when the token is rejected', async () => {
    stubFetch(() => json({ ok: false }, 401))
    render(<Page t={t} />)
    await screen.findByText('unauthorized')
  })
})
