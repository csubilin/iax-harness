import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/index.ts'

/** One captured route. */
interface Route {
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

/** A minimal response that records the status and body. */
function response(): { res: ServerResponse; status: () => number; body: () => string; bytes: () => Buffer } {
  const chunks: Buffer[] = []
  const state = { status: 0, headersSent: false }
  const res = {
    get headersSent() { return state.headersSent },
    get statusCode() { return state.status },
    writeHead(status: number): void {
      state.status = status
      state.headersSent = true
    },
    end(chunk?: string | Buffer): void {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    },
  }
  return {
    res: res as unknown as ServerResponse,
    status: () => state.status,
    body: () => Buffer.concat(chunks).toString('utf8'),
    bytes: () => Buffer.concat(chunks),
  }
}

/** A minimal request with an optional JSON or raw body and bearer token. */
function request(method: string, url: string, body?: unknown, token?: string): IncomingMessage {
  const chunk: Buffer[] = []
  if (body !== undefined) chunk.push(Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)))
  const stream = Readable.from(chunk)
  return Object.assign(stream, {
    method,
    url,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  }) as unknown as IncomingMessage
}

/** Parse one response body as a JSON object. */
function json(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('response body is not a JSON object')
  }
  return parsed as Record<string, unknown>
}

describe('platform insights routes', () => {
  let routes: Map<string, Route>
  let disposers: (() => void)[]
  let directory: string

  beforeEach(() => {
    process.env.TEST_INGEST = 'ingest-secret'
    process.env.TEST_ADMIN = 'admin-secret'
    routes = new Map()
    disposers = []
    directory = mkdtempSync(join(tmpdir(), 'platform-insights-'))
    const ctx = {
      webServer: {
        register: (route: Route & { path: string }) => {
          routes.set(route.path, route)
          return () => {}
        },
      },
      effect: (callback: () => (() => void) | undefined) => {
        const dispose = callback()
        if (typeof dispose === 'function') disposers.push(dispose)
        return () => {}
      },
      logger: { warn: () => {}, error: () => {} },
    } as unknown as Context
    apply(ctx, {
      database: ':memory:',
      filesDir: directory,
      ingestTokenEnv: 'TEST_INGEST',
      adminTokenEnv: 'TEST_ADMIN',
    })
  })

  afterEach(() => {
    for (const dispose of disposers.reverse()) dispose()
    delete process.env.TEST_INGEST
    delete process.env.TEST_ADMIN
  })

  /** Call one captured route and await its wrapped promise. */
  async function call(path: string, req: IncomingMessage): Promise<{ status: number; body: string; bytes: Buffer }> {
    const route = routes.get(path)
    if (route === undefined) throw new Error(`route ${path} was not registered`)
    const out = response()
    await route.handler(req, out.res)
    return { status: out.status(), body: out.body(), bytes: out.bytes() }
  }

  it('answers health without a token', async () => {
    const result = await call('/insights/v1/health', request('GET', '/insights/v1/health'))
    expect(result.status).toBe(200)
  })

  it('refuses ingest without or with the wrong token', async () => {
    const missing = await call('/insights/v1/events', request('POST', '/insights/v1/events', { events: [] }))
    expect(missing.status).toBe(401)
    const wrong = await call('/insights/v1/events', request('POST', '/insights/v1/events', { events: [] }, 'nope'))
    expect(wrong.status).toBe(401)
  })

  it('accepts a gap event and exposes the demand to the admin', async () => {
    const ingest = await call('/insights/v1/events', request('POST', '/insights/v1/events', {
      events: [{
        schema_version: 1,
        event_id: 'e1',
        occurred_at: Date.now(),
        anonymous_id: 'user-a',
        session_id: 'session',
        domain: 'iam',
        tool: 'iam_algorithm_search',
        outcome: 'gap',
        reason: 'search-zero',
        query_sha256: 'key',
      }],
    }, 'ingest-secret'))
    expect(ingest.status).toBe(202)
    expect(json(ingest.body)).toMatchObject({ ok: true, accepted: 1 })

    const admin = await call('/insights/v1/admin/demands', request('GET', '/insights/v1/admin/demands', undefined, 'admin-secret'))
    expect(admin.status).toBe(200)
    const demands = json(admin.body)['demands']
    expect(Array.isArray(demands)).toBe(true)
    if (Array.isArray(demands)) expect(demands).toHaveLength(1)

    const unauthorized = await call('/insights/v1/admin/demands', request('GET', '/insights/v1/admin/demands'))
    expect(unauthorized.status).toBe(401)
  })

  it('pages the admin lists and rejects an invalid window', async () => {
    const seed = async (id: string, query: string): Promise<void> => {
      const result = await call('/insights/v1/events', request('POST', '/insights/v1/events', {
        events: [{
          schema_version: 1,
          event_id: id,
          occurred_at: Date.now(),
          anonymous_id: id,
          session_id: 'session',
          domain: 'iam',
          tool: 'iam_algorithm_search',
          outcome: 'gap',
          reason: 'search-zero',
          query_sha256: query,
        }],
      }, 'ingest-secret'))
      expect(result.status).toBe(202)
    }
    await seed('user-a', 'key-a')
    await seed('user-b', 'key-b')

    const first = await call('/insights/v1/admin/demands',
      request('GET', '/insights/v1/admin/demands?limit=1&offset=0', undefined, 'admin-secret'))
    const firstBody = json(first.body)
    expect(firstBody['total']).toBe(2)
    const firstRows = firstBody['demands'] as { demand_id: string }[]
    expect(firstRows).toHaveLength(1)

    const second = await call('/insights/v1/admin/demands',
      request('GET', '/insights/v1/admin/demands?limit=1&offset=1', undefined, 'admin-secret'))
    const secondBody = json(second.body)
    expect(secondBody['total']).toBe(2)
    expect((secondBody['demands'] as { demand_id: string }[])[0]?.demand_id).not.toBe(firstRows[0]?.demand_id)

    for (const path of ['reports', 'errors', 'demands', 'submissions', 'audit']) {
      const list = await call(`/insights/v1/admin/${path}`, request('GET', `/insights/v1/admin/${path}`, undefined, 'admin-secret'))
      expect(list.status).toBe(200)
      expect(typeof json(list.body)['total']).toBe('number')
    }

    const invalid = await call('/insights/v1/admin/demands',
      request('GET', '/insights/v1/admin/demands?limit=0', undefined, 'admin-secret'))
    expect(invalid.status).toBe(400)
  })

  it('accepts a report and lists its cluster', async () => {
    const result = await call('/insights/v1/reports', request('POST', '/insights/v1/reports', {
      report: {
        schema_version: 1,
        report_id: 'report-1',
        event_id: 'event-1',
        anonymous_id: 'user-a',
        consent: { scope: 'minimal', label: 'Upload minimal report (metadata only)' },
        algorithm: { domain: 'iac', tool: 'iac_algorithm_run', id: 'geometry.polygon.boolean' },
        failure: { name: 'HarnessError', code: 'ALGORITHM_BRIDGE_FAILED', message: 'boom' },
      },
    }, 'ingest-secret'))
    expect(result.status).toBe(202)
    const errors = await call('/insights/v1/admin/errors', request('GET', '/insights/v1/admin/errors', undefined, 'admin-secret'))
    const clusters = json(errors.body)['errors']
    expect(Array.isArray(clusters)).toBe(true)
    if (Array.isArray(clusters)) expect(clusters).toHaveLength(1)
  })

  it('stores and serves a report attachment', async () => {
    const content = Buffer.from('a note')
    const sha = createHash('sha256').update(content).digest('hex')
    const posted = await call('/insights/v1/reports', request('POST', '/insights/v1/reports', {
      report: {
        schema_version: 1,
        report_id: 'report-2',
        event_id: 'event-2',
        anonymous_id: 'user-a',
        consent: { scope: 'minimal', label: 'Upload minimal report (metadata only)' },
        algorithm: { domain: 'iac', tool: 'iac_algorithm_run', id: 'geometry.polygon.boolean' },
        failure: { name: 'HarnessError', code: 'ALGORITHM_BRIDGE_FAILED', message: 'boom' },
        attachments: [{ name: 'note.txt', sha256: sha, bytes: content.length }],
      },
    }, 'ingest-secret'))
    expect(posted.status).toBe(202)

    const put = await call('/insights/v1/reports/files', request(
      'PUT',
      `/insights/v1/reports/files?id=report-2&sha256=${sha}&name=note.txt`,
      content,
      'ingest-secret',
    ))
    expect(put.status).toBe(201)

    const get = await call('/insights/v1/admin/files', request(
      'GET',
      `/insights/v1/admin/files?kind=report&id=report-2&sha256=${sha}`,
      undefined,
      'admin-secret',
    ))
    expect(get.status).toBe(200)
    expect(get.bytes).toEqual(content)
  })

  it('validates a submission manifest and its file paths', async () => {
    const sha = createHash('sha256').update('x').digest('hex')
    const valid = await call('/insights/v1/submissions', request('POST', '/insights/v1/submissions', {
      submission: {
        schema_version: 1,
        submission_id: 'sub-1',
        anonymous_id: 'user-b',
        domain: 'iam',
        algorithm: { id: 'slope.stability', title: 'Slope stability' },
        manifest: { id: 'slope.stability' },
        license: { statement: 'MIT' },
        consent: { statement: 'I have the right to contribute this.' },
        files: [{ path: 'algorithm.py', sha256: sha, bytes: 1, kind: 'source' }],
      },
    }, 'ingest-secret'))
    expect(valid.status).toBe(202)

    const escaping = await call('/insights/v1/submissions', request('POST', '/insights/v1/submissions', {
      submission: {
        schema_version: 1,
        submission_id: 'sub-2',
        anonymous_id: 'user-b',
        domain: 'iam',
        algorithm: { id: 'slope.stability', title: 'Slope stability' },
        manifest: { id: 'slope.stability' },
        license: { statement: 'MIT' },
        consent: { statement: 'I have the right to contribute this.' },
        files: [{ path: '../escape.py', sha256: sha, bytes: 1, kind: 'source' }],
      },
    }, 'ingest-secret'))
    expect(escaping.status).toBe(400)
  })

  it('serves settings and removes a deleted identity\'s files', async () => {
    const settings = await call('/insights/v1/admin/settings', request('GET', '/insights/v1/admin/settings', undefined, 'admin-secret'))
    expect(settings.status).toBe(200)
    expect(json(settings.body)['settings']).toMatchObject({ demandDistinctUsers: 3, notificationWebhook: false })

    const content = Buffer.from('delete me')
    const sha = createHash('sha256').update(content).digest('hex')
    const posted = await call('/insights/v1/reports', request('POST', '/insights/v1/reports', {
      report: {
        schema_version: 1,
        report_id: 'report-delete',
        event_id: 'event-delete',
        anonymous_id: 'user-delete',
        consent: { scope: 'minimal', label: 'Upload minimal report (metadata only)' },
        algorithm: { domain: 'iac', tool: 'iac_algorithm_run', id: 'geometry.polygon.boolean' },
        failure: { name: 'HarnessError', code: 'ALGORITHM_BRIDGE_FAILED', message: 'boom' },
        attachments: [{ name: 'note.txt', sha256: sha, bytes: content.length }],
      },
    }, 'ingest-secret'))
    expect(posted.status).toBe(202)
    const put = await call('/insights/v1/reports/files', request(
      'PUT',
      `/insights/v1/reports/files?id=report-delete&sha256=${sha}&name=note.txt`,
      content,
      'ingest-secret',
    ))
    expect(put.status).toBe(201)
    const stored = join(directory, 'reports', 'report-delete', sha)
    expect(existsSync(stored)).toBe(true)

    const deleted = await call('/insights/v1/admin/delete', request(
      'POST',
      '/insights/v1/admin/delete',
      { anonymous_id: 'user-delete' },
      'admin-secret',
    ))
    expect(deleted.status).toBe(200)
    expect(existsSync(stored)).toBe(false)

    const audit = await call('/insights/v1/admin/audit', request('GET', '/insights/v1/admin/audit', undefined, 'admin-secret'))
    const events = json(audit.body)['audit']
    expect(Array.isArray(events)).toBe(true)
    if (Array.isArray(events)) expect(events.length).toBeGreaterThan(0)
  })
})
