/**
 * Platform insights server: authenticated ingest for algorithm outcomes,
 * reports, demands and submissions; SQLite aggregation; a small admin JSON API
 * for the console. The plugin owns its routes, database and timers through the
 * Cordis lifecycle.
 * @module @deepseek-ai/dsh-platform-insights
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { INSIGHTS_SCHEMA_VERSION } from '@deepseek-ai/dsh-insights-protocol'
import z from '@deepseek-ai/schemastery'
import { numberColumn, type InsightsService, upsertCluster, upsertDemand } from './aggregation.ts'
import { applyInsightsDeployment, readInsightsDeployment } from './deployment.ts'
import { HttpError } from './http-error.ts'
import { ingestEvent } from './ingest.ts'
import { openDatabase } from './schema.ts'
import { record, requiredDomain, requiredId, requiredNumber, requiredSha, requiredString, safeFileName, safeRelativePath } from './validation.ts'

export type { InsightsService } from './aggregation.ts'

/** Server configuration; every field has a local default. */
export interface Config {
  /** Database file; empty selects `<DSH_HOME>/platform-insights/insights.sqlite`. */
  database?: string
  /** Directory for future attachment storage. */
  filesDir?: string
  /** Environment variable holding the write-only ingest token. */
  ingestTokenEnv?: string
  /** Environment variable holding the admin token. */
  adminTokenEnv?: string
  /** Distinct anonymous users required before a demand opens. */
  demandDistinctUsers?: number
  /** Rolling window, in days, for the distinct-user count. */
  demandWindowDays?: number
  /** Days to retain raw outcomes and reports. */
  retentionDays?: number
  /** Largest uploaded report attachment or submission file, in bytes. */
  maxFileBytes?: number
  /** Largest complete submission, in bytes. */
  maxSubmissionBytes?: number
  /** Fixed-window ingest request ceiling per minute. */
  ingestRequestsPerMinute?: number
  /** Fixed-window admin request ceiling per minute. */
  adminRequestsPerMinute?: number
  /** Webhook notified once for each new open demand or error cluster. */
  notificationWebhook?: string
  /** GitHub repository owner for optional issue creation. */
  githubOwner?: string
  /** GitHub repository name for optional issue creation. */
  githubRepo?: string
  /** Environment variable holding the GitHub token. */
  githubTokenEnv?: string
  /** Comma-separated labels applied to created issues. */
  githubLabels?: string
}

/** Runtime schema for one server row. */
export const Config: z<Config> = z.object({
  database: z.string().default(''),
  filesDir: z.string().default(''),
  ingestTokenEnv: z.string().default('IAX_INSIGHTS_INGEST_TOKEN'),
  adminTokenEnv: z.string().default('IAX_INSIGHTS_ADMIN_TOKEN'),
  demandDistinctUsers: z.number().step(1).min(1).max(10_000).default(3),
  demandWindowDays: z.number().step(1).min(1).max(3650).default(30),
  retentionDays: z.number().step(1).min(1).max(3650).default(180),
  maxFileBytes: z.number().step(1).min(1024).max(1024 * 1024 * 1024).default(104_857_600),
  maxSubmissionBytes: z.number().step(1).min(1024).max(1024 * 1024 * 1024).default(104_857_600),
  ingestRequestsPerMinute: z.number().step(1).min(1).max(1_000_000).default(120),
  adminRequestsPerMinute: z.number().step(1).min(1).max(1_000_000).default(60),
  notificationWebhook: z.string().default(''),
  githubOwner: z.string().default(''),
  githubRepo: z.string().default(''),
  githubTokenEnv: z.string().default('GITHUB_TOKEN'),
  githubLabels: z.string().default('algorithm-insights'),
})

export const name = 'platform-insights'
export const inject = ['webServer']


/** Send one JSON response. */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/** Read one JSON body under a byte ceiling. */
async function readJson(req: IncomingMessage, limit = 2 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += bytes.length
    if (size > limit) throw new HttpError(413, `request exceeds ${limit} bytes`)
    chunks.push(bytes)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new HttpError(400, 'request body is not JSON')
  }
}

/** Read one raw body under a byte ceiling. */
async function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += bytes.length
    if (size > limit) throw new HttpError(413, `file exceeds ${limit} bytes`)
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}

/** Parse a stored or supplied JSON object, or throw a request error. */
function jsonObject(text: unknown, field: string): Record<string, unknown> {
  if (typeof text !== 'string') throw new HttpError(400, `${field} is missing`)
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new HttpError(400, `${field} is not JSON`)
  }
  const value = record(parsed)
  if (value === undefined) throw new HttpError(400, `${field} must be an object`)
  return value
}

/** Constant-time bearer comparison. */
function bearerMatches(req: IncomingMessage, expected: string): boolean {
  const header = req.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const supplied = Buffer.from(header.slice('Bearer '.length))
  const wanted = Buffer.from(expected)
  return supplied.length === wanted.length && timingSafeEqual(supplied, wanted)
}









/** The admin list window; `limit` defaults to 50 and is capped at 200. */
function pageOf(url: URL): { limit: number; offset: number } {
  const limit = Number(url.searchParams.get('limit') ?? 50)
  const offset = Number(url.searchParams.get('offset') ?? 0)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new HttpError(400, 'limit must be an integer between 1 and 200')
  }
  if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, 'offset must be a non-negative integer')
  return { limit, offset }
}

/** Project one string column out of database rows. */
function columnStrings(rows: readonly unknown[], key: string): string[] {
  return rows.flatMap((row) => {
    const value = record(row)?.[key]
    return typeof value === 'string' ? [value] : []
  })
}







/** Validate and store one report; return its id. */
function ingestReport(service: InsightsService, report: Record<string, unknown>): string {
  if (report['schema_version'] !== INSIGHTS_SCHEMA_VERSION) {
    throw new HttpError(400, `schema_version must be ${INSIGHTS_SCHEMA_VERSION}`)
  }
  const reportId = requiredId(report['report_id'], 'report_id')
  const anonymousId = requiredString(report['anonymous_id'], 'anonymous_id')
  const algorithm = record(report['algorithm'])
  const domain = requiredDomain(algorithm?.['domain'])
  requiredString(algorithm?.['tool'], 'algorithm.tool')
  const algorithmId = typeof algorithm?.['id'] === 'string' ? algorithm['id'] : undefined
  const failure = record(report['failure'])
  if (failure === undefined) throw new HttpError(400, 'failure must be an object')
  const errorName = requiredString(failure['name'], 'failure.name')
  const errorCode = requiredString(failure['code'], 'failure.code')
  requiredString(failure['message'], 'failure.message')
  const consent = record(report['consent'])
  const consentScope = requiredString(consent?.['scope'], 'consent.scope')
  if (consentScope !== 'minimal' && consentScope !== 'session') {
    throw new HttpError(400, 'consent.scope must be minimal or session')
  }
  const consentLabel = requiredString(consent?.['label'], 'consent.label')
  const attachments = report['attachments']
  if (attachments !== undefined) {
    if (!Array.isArray(attachments)) throw new HttpError(400, 'attachments must be an array')
    let total = 0
    for (const item of attachments) {
      const file = record(item)
      if (file === undefined) throw new HttpError(400, 'each attachment must be an object')
      safeFileName(file['name'], 'attachments[].name')
      requiredSha(file['sha256'], 'attachments[].sha256')
      total += requiredNumber(file['bytes'], 'attachments[].bytes')
    }
    if (total > service.config.maxSubmissionBytes) {
      throw new HttpError(413, 'report attachments exceed the configured total')
    }
  }
  const result = service.db.prepare(`
    INSERT OR IGNORE INTO reports (
      report_id, event_id, received_at, anonymous_id, consent_scope, consent_label,
      domain, algorithm, error_name, error_code, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    reportId,
    typeof report['event_id'] === 'string' ? report['event_id'] : '',
    Date.now(), anonymousId, consentScope, consentLabel, domain,
    algorithmId ?? null, errorName, errorCode,
    JSON.stringify(report),
  )
  if (result.changes > 0) {
    upsertCluster(service, {
      domain,
      ...algorithmId === undefined ? {} : { algorithm: algorithmId },
      reason: errorCode,
      errorCode,
      anonymousId,
      at: Date.now(),
    })
  }
  return reportId
}

/** Write one audit row. */
function audit(
  service: InsightsService,
  action: string,
  objectType: string,
  objectId: string,
  detail: unknown,
): void {
  service.db.prepare(`
    INSERT INTO audit_log (at, actor, action, object_type, object_id, detail_json) VALUES (?, ?, ?, ?, ?, ?)
  `).run(Date.now(), 'admin', action, objectType, objectId, JSON.stringify(detail))
}

/** Recompute both distinct-user counters after an identity deletion. */
function recomputeDistinctUsers(db: DatabaseSync): void {
  db.exec(`
    UPDATE demands SET distinct_users =
      (SELECT COUNT(DISTINCT anonymous_id) FROM demand_users WHERE demand_id = demands.demand_id);
    UPDATE error_clusters SET distinct_users =
      (SELECT COUNT(DISTINCT anonymous_id) FROM cluster_users WHERE cluster_id = error_clusters.cluster_id);
  `)
}

/**
 * Mount the ingest and admin routes, the database and the retention timer.
 * @param ctx - Host context with a web server.
 * @param config - deployment settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const resolved: Required<Config> = {
    database: config.database?.trim() || join(home, 'platform-insights', 'insights.sqlite'),
    filesDir: config.filesDir?.trim() || join(home, 'platform-insights', 'files'),
    ingestTokenEnv: config.ingestTokenEnv ?? 'IAX_INSIGHTS_INGEST_TOKEN',
    adminTokenEnv: config.adminTokenEnv ?? 'IAX_INSIGHTS_ADMIN_TOKEN',
    demandDistinctUsers: config.demandDistinctUsers ?? 3,
    demandWindowDays: config.demandWindowDays ?? 30,
    retentionDays: config.retentionDays ?? 180,
    maxFileBytes: config.maxFileBytes ?? 104_857_600,
    maxSubmissionBytes: config.maxSubmissionBytes ?? 104_857_600,
    ingestRequestsPerMinute: config.ingestRequestsPerMinute ?? 120,
    adminRequestsPerMinute: config.adminRequestsPerMinute ?? 60,
    notificationWebhook: config.notificationWebhook ?? '',
    githubOwner: config.githubOwner ?? '',
    githubRepo: config.githubRepo ?? '',
    githubTokenEnv: config.githubTokenEnv ?? 'GITHUB_TOKEN',
    githubLabels: config.githubLabels ?? 'algorithm-insights',
  }
  applyInsightsDeployment(
    readInsightsDeployment(home, ctx.logger),
    resolved.ingestTokenEnv,
    resolved.adminTokenEnv,
  )
  const db = openDatabase(resolved.database)
  mkdirSync(resolved.filesDir, { recursive: true })
  const service: InsightsService = { db, config: resolved, logger: ctx.logger }

  ctx.effect(() => () => { db.close() }, 'platform-insights: database')

  const ingestToken = (): string => process.env[resolved.ingestTokenEnv] ?? ''
  const adminToken = (): string => process.env[resolved.adminTokenEnv] ?? ''
  const rateWindows = new Map<string, { start: number; count: number }>()
  const withinLimit = (kind: 'ingest' | 'admin', token: string, limit: number): boolean => {
    const now = Date.now()
    const key = `${kind}:${token}`
    const current = rateWindows.get(key)
    if (current === undefined || now - current.start >= 60_000) {
      rateWindows.set(key, { start: now, count: 1 })
      return true
    }
    if (current.count >= limit) return false
    current.count += 1
    return true
  }

  type Auth = 'none' | 'ingest' | 'admin'
  type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>
  const route = (method: string, path: string, auth: Auth, handler: Handler): void => {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path,
      auth: 'anonymous',
      handler: (req, res) => {
        return (async () => {
          const url = new URL(req.url ?? path, 'http://localhost')
          if (req.method !== method) {
            sendJson(res, 405, { ok: false, error: `method ${req.method ?? ''} is not allowed` })
            return
          }
          if (auth !== 'none') {
            const expected = auth === 'ingest' ? ingestToken() : adminToken()
            if (expected.length === 0) {
              sendJson(res, 503, { ok: false, error: `${auth} token is not configured` })
              return
            }
            if (!bearerMatches(req, expected)) {
              sendJson(res, 401, { ok: false, error: 'unauthorized' })
              return
            }
            const limit = auth === 'ingest' ? resolved.ingestRequestsPerMinute : resolved.adminRequestsPerMinute
            if (!withinLimit(auth, expected, limit)) {
              sendJson(res, 429, { ok: false, error: 'rate limit exceeded' })
              return
            }
          }
          await handler(req, res, url)
        })().catch((error: unknown) => {
          if (error instanceof HttpError) {
            sendJson(res, error.status, { ok: false, error: error.message })
            return
          }
          ctx.logger.error(error)
          sendJson(res, 500, { ok: false, error: 'internal error' })
        })
      },
    }), `platform-insights: ${method} ${path}`)
  }

  route('GET', '/insights/v1/health', 'none', (_req, res) => {
    sendJson(res, 200, { ok: true, schema_version: 1 })
  })

  route('POST', '/insights/v1/events', 'ingest', async (req, res) => {
    const body = record(await readJson(req))
    const events = body?.['events']
    if (!Array.isArray(events)) throw new HttpError(400, 'events must be an array')
    let accepted = 0
    for (const raw of events) {
      const event = record(raw)
      if (event !== undefined && ingestEvent(service, event)) accepted++
    }
    sendJson(res, 202, { ok: true, accepted })
  })

  route('POST', '/insights/v1/reports', 'ingest', async (req, res) => {
    const body = record(await readJson(req))
    const report = record(body?.['report'])
    if (report === undefined) throw new HttpError(400, 'report must be an object')
    sendJson(res, 202, { ok: true, report_id: ingestReport(service, report) })
  })

  route('POST', '/insights/v1/demands', 'ingest', async (req, res) => {
    const body = record(await readJson(req))
    const demand = record(body?.['demand'])
    if (demand === undefined) throw new HttpError(400, 'demand must be an object')
    if (demand['schema_version'] !== INSIGHTS_SCHEMA_VERSION) {
      throw new HttpError(400, `schema_version must be ${INSIGHTS_SCHEMA_VERSION}`)
    }
    const domain = requiredDomain(demand['domain'])
    const anonymousId = requiredString(demand['anonymous_id'], 'anonymous_id')
    const keyText = typeof demand['key_text'] === 'string' ? demand['key_text'] : undefined
    const keySha = requiredString(demand['key_sha256'], 'key_sha256')
    const at = typeof demand['created_at'] === 'number' ? demand['created_at'] : Date.now()
    const result = upsertDemand(service, {
      domain,
      keySha,
      ...keyText === undefined ? {} : { keyText },
      signal: 'explicit-request',
      anonymousId,
      at,
    })
    sendJson(res, 202, { ok: true, demand_id: result.demandId, distinct_users: result.distinct })
  })

  route('POST', '/insights/v1/submissions', 'ingest', async (req, res) => {
    const body = record(await readJson(req))
    const submission = record(body?.['submission'])
    if (submission === undefined) throw new HttpError(400, 'submission must be an object')
    if (submission['schema_version'] !== INSIGHTS_SCHEMA_VERSION) {
      throw new HttpError(400, `schema_version must be ${INSIGHTS_SCHEMA_VERSION}`)
    }
    const submissionId = requiredId(submission['submission_id'], 'submission_id')
    const anonymousId = requiredString(submission['anonymous_id'], 'anonymous_id')
    const domain = requiredDomain(submission['domain'])
    const algorithm = record(submission['algorithm'])
    const algorithmId = requiredString(algorithm?.['id'], 'algorithm.id')
    requiredString(algorithm?.['title'], 'algorithm.title')
    const operation = typeof algorithm?.['operation'] === 'string' ? algorithm['operation'] : undefined
    const manifest = record(submission['manifest'])
    if (manifest === undefined || Object.keys(manifest).length === 0) {
      throw new HttpError(400, 'manifest must be a non-empty object')
    }
    const license = record(submission['license'])
    requiredString(license?.['statement'], 'license.statement')
    const consent = record(submission['consent'])
    requiredString(consent?.['statement'], 'consent.statement')
    const files = submission['files']
    if (!Array.isArray(files) || files.length === 0) throw new HttpError(400, 'files must be a non-empty array')
    let total = 0
    for (const item of files) {
      const file = record(item)
      if (file === undefined) throw new HttpError(400, 'each file must be an object')
      safeRelativePath(file['path'], 'files[].path')
      requiredSha(file['sha256'], 'files[].sha256')
      total += requiredNumber(file['bytes'], 'files[].bytes')
    }
    if (total > resolved.maxSubmissionBytes) {
      throw new HttpError(413, 'submission files exceed the configured total')
    }
    service.db.prepare(`
      INSERT OR IGNORE INTO submissions (
        submission_id, received_at, anonymous_id, domain, algorithm_id, operation, payload_json, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'received')
    `).run(submissionId, Date.now(), anonymousId, domain, algorithmId, operation ?? null, JSON.stringify(submission))
    sendJson(res, 202, { ok: true, submission_id: submissionId })
  })

  route('PUT', '/insights/v1/reports/files', 'ingest', async (req, res, url) => {
    const reportId = url.searchParams.get('id')
    const sha = url.searchParams.get('sha256')
    const name = url.searchParams.get('name')
    if (reportId === null || sha === null || name === null) {
      throw new HttpError(400, 'id, sha256 and name are required')
    }
    requiredId(reportId, 'id')
    const sha256 = requiredSha(sha, 'sha256')
    const fileName = safeFileName(name, 'name')
    const row = db.prepare('SELECT payload_json FROM reports WHERE report_id = ?').get(reportId)
    const payload = jsonObject(record(row)?.['payload_json'], 'report payload')
    const attachments = payload['attachments']
    if (!Array.isArray(attachments)) throw new HttpError(400, 'report has no attachments list')
    const attachment = attachments
      .flatMap((item) => {
        const value = record(item)
        return value === undefined ? [] : [value]
      })
      .find(item => item['sha256'] === sha256 && item['name'] === fileName)
    if (attachment === undefined) throw new HttpError(400, 'attachment is not listed by the report')
    const bytes = await readBytes(req, resolved.maxFileBytes)
    if (bytes.length !== attachment['bytes']) throw new HttpError(400, 'attachment size does not match')
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new HttpError(400, 'attachment hash does not match')
    }
    const storage = join(resolved.filesDir, 'reports', reportId, sha256)
    await mkdir(dirname(storage), { recursive: true })
    await writeFile(storage, bytes)
    db.prepare(`
      INSERT OR REPLACE INTO attachments (report_id, name, sha256, bytes, storage_path) VALUES (?, ?, ?, ?, ?)
    `).run(reportId, fileName, sha256, bytes.length, storage)
    sendJson(res, 201, { ok: true })
  })

  route('PUT', '/insights/v1/submissions/files', 'ingest', async (req, res, url) => {
    const submissionId = url.searchParams.get('id')
    const filePath = url.searchParams.get('path')
    const sha = url.searchParams.get('sha256')
    if (submissionId === null || filePath === null || sha === null) {
      throw new HttpError(400, 'id, path and sha256 are required')
    }
    requiredId(submissionId, 'id')
    const sha256 = requiredSha(sha, 'sha256')
    const normalizedPath = safeRelativePath(filePath, 'path')
    const row = db.prepare('SELECT payload_json FROM submissions WHERE submission_id = ?').get(submissionId)
    const payload = jsonObject(record(row)?.['payload_json'], 'submission payload')
    const files = payload['files']
    if (!Array.isArray(files)) throw new HttpError(400, 'submission has no files list')
    const file = files
      .flatMap((item) => {
        const value = record(item)
        return value === undefined ? [] : [value]
      })
      .find(item => item['path'] === normalizedPath && item['sha256'] === sha256)
    if (file === undefined) throw new HttpError(400, 'file is not listed by the submission')
    const root = resolve(resolved.filesDir, 'submissions', submissionId)
    const storage = resolve(root, normalizedPath)
    const inside = relative(root, storage)
    if (inside.startsWith('..') || isAbsolute(inside)) throw new HttpError(400, 'file path escapes the submission')
    const bytes = await readBytes(req, resolved.maxFileBytes)
    if (bytes.length !== file['bytes']) throw new HttpError(400, 'file size does not match')
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new HttpError(400, 'file hash does not match')
    }
    await mkdir(dirname(storage), { recursive: true })
    await writeFile(storage, bytes)
    db.prepare(`
      INSERT OR REPLACE INTO submission_files (submission_id, path, sha256, bytes, storage_path) VALUES (?, ?, ?, ?, ?)
    `).run(submissionId, normalizedPath, sha256, bytes.length, storage)
    sendJson(res, 201, { ok: true })
  })

  route('GET', '/insights/v1/admin/reports', 'admin', (_req, res, url) => {
    const { limit, offset } = pageOf(url)
    sendJson(res, 200, {
      total: numberColumn(db.prepare('SELECT COUNT(*) AS n FROM reports').get(), 'n'),
      reports: db.prepare(`
        SELECT report_id, received_at, anonymous_id, consent_scope, domain, algorithm, error_name, error_code, payload_json
        FROM reports ORDER BY received_at DESC LIMIT ? OFFSET ?
      `).all(limit, offset),
    })
  })

  route('GET', '/insights/v1/admin/audit', 'admin', (_req, res, url) => {
    const { limit, offset } = pageOf(url)
    sendJson(res, 200, {
      total: numberColumn(db.prepare('SELECT COUNT(*) AS n FROM audit_log').get(), 'n'),
      audit: db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset),
    })
  })

  route('GET', '/insights/v1/admin/settings', 'admin', (_req, res) => {
    sendJson(res, 200, {
      settings: {
        demandDistinctUsers: resolved.demandDistinctUsers,
        demandWindowDays: resolved.demandWindowDays,
        retentionDays: resolved.retentionDays,
        maxFileBytes: resolved.maxFileBytes,
        maxSubmissionBytes: resolved.maxSubmissionBytes,
        ingestRequestsPerMinute: resolved.ingestRequestsPerMinute,
        adminRequestsPerMinute: resolved.adminRequestsPerMinute,
        notificationWebhook: resolved.notificationWebhook.length > 0,
        githubIssues: resolved.githubOwner.length > 0 && resolved.githubRepo.length > 0,
      },
    })
  })

  route('GET', '/insights/v1/admin/files', 'admin', async (_req, res, url) => {
    const kind = url.searchParams.get('kind')
    const id = url.searchParams.get('id')
    const sha = url.searchParams.get('sha256')
    if (id === null || sha === null) throw new HttpError(400, 'id and sha256 are required')
    const fileId = requiredId(id, 'id')
    const sha256 = requiredSha(sha, 'sha256')
    let storage: string
    let name: string
    if (kind === 'report') {
      const value = record(db.prepare('SELECT name, storage_path FROM attachments WHERE report_id = ? AND sha256 = ?').get(fileId, sha256))
      if (value === undefined || typeof value['name'] !== 'string' || typeof value['storage_path'] !== 'string') {
        throw new HttpError(404, 'attachment not found')
      }
      storage = value['storage_path']
      name = value['name']
    } else if (kind === 'submission') {
      const filePath = safeRelativePath(url.searchParams.get('path'), 'path')
      const value = record(db.prepare(`
        SELECT path, storage_path FROM submission_files WHERE submission_id = ? AND sha256 = ? AND path = ?
      `).get(fileId, sha256, filePath))
      if (value === undefined || typeof value['path'] !== 'string' || typeof value['storage_path'] !== 'string') {
        throw new HttpError(404, 'submission file not found')
      }
      storage = value['storage_path']
      name = basename(value['path'])
    } else {
      throw new HttpError(400, 'kind must be report or submission')
    }
    let bytes: Buffer
    try {
      bytes = await readFile(storage)
    } catch {
      throw new HttpError(404, 'stored file not found')
    }
    const safeName = name.replace(/["\\\r\n]/gu, '')
    audit(service, 'file-download', kind, fileId, { sha256, name: safeName })
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${safeName}"`,
      'content-length': bytes.length,
    })
    res.end(bytes)
  })

  route('GET', '/insights/v1/admin/overview', 'admin', (_req, res) => {
    const count = (table: string): number => numberColumn(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), 'n')
    sendJson(res, 200, {
      outcomes: count('outcomes'),
      reports: count('reports'),
      error_clusters: count('error_clusters'),
      demands: count('demands'),
      submissions: count('submissions'),
    })
  })

  route('GET', '/insights/v1/admin/errors', 'admin', (_req, res, url) => {
    const { limit, offset } = pageOf(url)
    sendJson(res, 200, {
      total: numberColumn(db.prepare('SELECT COUNT(*) AS n FROM error_clusters').get(), 'n'),
      errors: db.prepare('SELECT * FROM error_clusters ORDER BY last_seen DESC LIMIT ? OFFSET ?').all(limit, offset),
    })
  })

  route('GET', '/insights/v1/admin/demands', 'admin', (_req, res, url) => {
    const { limit, offset } = pageOf(url)
    sendJson(res, 200, {
      total: numberColumn(db.prepare('SELECT COUNT(*) AS n FROM demands').get(), 'n'),
      demands: db.prepare('SELECT * FROM demands ORDER BY distinct_users DESC, last_seen DESC LIMIT ? OFFSET ?')
        .all(limit, offset),
    })
  })

  route('GET', '/insights/v1/admin/submissions', 'admin', (_req, res, url) => {
    const { limit, offset } = pageOf(url)
    sendJson(res, 200, {
      total: numberColumn(db.prepare('SELECT COUNT(*) AS n FROM submissions').get(), 'n'),
      submissions: db.prepare('SELECT * FROM submissions ORDER BY received_at DESC LIMIT ? OFFSET ?').all(limit, offset),
    })
  })

  route('POST', '/insights/v1/admin/demand-update', 'admin', async (req, res, url) => {
    const id = url.searchParams.get('id')
    if (id === null) throw new HttpError(400, 'id is required')
    const body = record(await readJson(req))
    const status = body?.['status']
    if (status !== 'open' && status !== 'planned' && status !== 'done' && status !== 'wontfix') {
      throw new HttpError(400, 'status must be open, planned, done or wontfix')
    }
    const ticketUrl = typeof body?.['ticket_url'] === 'string' ? body['ticket_url'] : null
    db.prepare('UPDATE demands SET status = ?, ticket_url = ? WHERE demand_id = ?').run(status, ticketUrl, id)
    audit(service, 'demand-update', 'demand', id, { status })
    sendJson(res, 200, { ok: true })
  })

  route('POST', '/insights/v1/admin/submission-review', 'admin', async (req, res, url) => {
    const id = url.searchParams.get('id')
    if (id === null) throw new HttpError(400, 'id is required')
    const body = record(await readJson(req))
    const status = body?.['status']
    if (status !== 'accepted' && status !== 'rejected' && status !== 'needs-review') {
      throw new HttpError(400, 'status must be accepted, rejected or needs-review')
    }
    const note = typeof body?.['note'] === 'string' ? body['note'] : ''
    db.prepare('UPDATE submissions SET status = ?, review_json = ? WHERE submission_id = ?')
      .run(status, JSON.stringify({ status, note, at: Date.now() }), id)
    audit(service, 'submission-review', 'submission', id, { status, note })
    sendJson(res, 200, { ok: true })
  })

  route('POST', '/insights/v1/admin/delete', 'admin', async (req, res) => {
    const body = record(await readJson(req))
    const anonymousId = requiredString(body?.['anonymous_id'], 'anonymous_id')
    const reportIds = columnStrings(
      db.prepare('SELECT report_id FROM reports WHERE anonymous_id = ?').all(anonymousId),
      'report_id',
    )
    const submissionIds = columnStrings(
      db.prepare('SELECT submission_id FROM submissions WHERE anonymous_id = ?').all(anonymousId),
      'submission_id',
    )
    for (const reportId of reportIds) {
      await rm(join(resolved.filesDir, 'reports', reportId), { recursive: true, force: true })
    }
    for (const submissionId of submissionIds) {
      await rm(join(resolved.filesDir, 'submissions', submissionId), { recursive: true, force: true })
    }
    db.prepare('DELETE FROM attachments WHERE report_id IN (SELECT report_id FROM reports WHERE anonymous_id = ?)')
      .run(anonymousId)
    db.prepare('DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM submissions WHERE anonymous_id = ?)')
      .run(anonymousId)
    db.prepare('DELETE FROM outcomes WHERE anonymous_id = ?').run(anonymousId)
    db.prepare('DELETE FROM reports WHERE anonymous_id = ?').run(anonymousId)
    db.prepare('DELETE FROM submissions WHERE anonymous_id = ?').run(anonymousId)
    db.prepare('DELETE FROM demand_users WHERE anonymous_id = ?').run(anonymousId)
    db.prepare('DELETE FROM cluster_users WHERE anonymous_id = ?').run(anonymousId)
    recomputeDistinctUsers(db)
    audit(service, 'anonymous-delete', 'anonymous', anonymousId, {})
    sendJson(res, 200, { ok: true })
  })

  ctx.effect(() => {
    const cleanup = async (): Promise<void> => {
      const cutoff = Date.now() - resolved.retentionDays * 86_400_000
      const expired = columnStrings(
        db.prepare('SELECT report_id FROM reports WHERE received_at < ?').all(cutoff),
        'report_id',
      )
      for (const reportId of expired) {
        await rm(join(resolved.filesDir, 'reports', reportId), { recursive: true, force: true })
      }
      db.prepare('DELETE FROM attachments WHERE report_id IN (SELECT report_id FROM reports WHERE received_at < ?)')
        .run(cutoff)
      db.prepare('DELETE FROM reports WHERE received_at < ?').run(cutoff)
      db.prepare('DELETE FROM outcomes WHERE occurred_at < ?').run(cutoff)
    }
    const timer = setInterval(() => {
      void cleanup().catch((error: unknown) => { ctx.logger.warn(error) })
    }, 86_400_000)
    return () => { clearInterval(timer) }
  }, 'platform-insights: retention timer')
}
