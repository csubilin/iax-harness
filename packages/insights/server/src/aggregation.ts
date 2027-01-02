/**
 * Demand and error-cluster aggregation for the platform insights service.
 * @module @deepseek-ai/dsh-platform-insights/src/aggregation
 */

import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Config } from './index.ts'
import { record } from './validation.ts'

/**
 * Preserve a non-negative integer from a row that may be absent.
 * @param row - the database row, when present.
 * @param key - the column to read.
 * @returns the number, or zero for any other value.
 */
export function numberColumn(row: unknown, key: string): number {
  const value = record(row)?.[key]
  return typeof value === 'number' ? value : 0
}

/**
 * A stable short id.
 * @param value - the input to hash.
 * @returns the first 32 hex characters of its SHA-256 digest.
 */
export function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

/**
 * The UTC day of one epoch-millisecond time.
 * @param time - epoch milliseconds.
 * @returns the day as `YYYY-MM-DD`.
 */
function utcDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10)
}

/** One upsert input for a demand. */
interface DemandInput {
  domain: 'iam' | 'iac' | 'iaa'
  operation?: string
  keySha: string
  keyText?: string
  signal: string
  anonymousId: string
  at: number
}

/** One service instance's state, decoupled from Cordis for tests. */
export interface InsightsService {
  db: DatabaseSync
  config: Required<Config>
  logger: { warn(error: unknown): void }
}

/**
 * Upsert one demand and its per-user/day row; return its id and counts.
 * @param service - the open database and its settings.
 * @param input - the demand fields from the request.
 * @returns the demand id, its distinct-user count, and whether it opened.
 */
export function upsertDemand(service: InsightsService, input: DemandInput): { demandId: string; distinct: number; opened: boolean } {
  const { db, config } = service
  const demandId = hash(`${input.domain}|${input.operation ?? ''}|${input.keySha}`)
  const existing = db.prepare('SELECT notified_at FROM demands WHERE demand_id = ?').get(demandId)
  if (existing === undefined) {
    db.prepare(`
      INSERT INTO demands (demand_id, domain, operation, key_sha256, key_text, signal, first_seen, last_seen, event_count, distinct_users)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0)
    `).run(
      demandId, input.domain, input.operation ?? null, input.keySha, input.keyText ?? null,
      input.signal, input.at, input.at,
    )
  } else {
    db.prepare(`
      UPDATE demands SET last_seen = ?, event_count = event_count + 1,
        key_text = COALESCE(key_text, ?) WHERE demand_id = ?
    `).run(input.at, input.keyText ?? null, demandId)
  }
  db.prepare('INSERT OR IGNORE INTO demand_users (demand_id, anonymous_id, day) VALUES (?, ?, ?)')
    .run(demandId, input.anonymousId, utcDay(input.at))
  const cutoff = utcDay(Date.now() - config.demandWindowDays * 86_400_000)
  const countRow = db.prepare(`
    SELECT COUNT(DISTINCT anonymous_id) AS n FROM demand_users WHERE demand_id = ? AND day >= ?
  `).get(demandId, cutoff)
  const distinct = numberColumn(countRow, 'n')
  db.prepare('UPDATE demands SET distinct_users = ? WHERE demand_id = ?').run(distinct, demandId)
  const current = db.prepare('SELECT notified_at, status, key_text, domain FROM demands WHERE demand_id = ?').get(demandId)
  const notifiedAt = record(current)?.['notified_at']
  const status = record(current)?.['status']
  const opened = notifiedAt === null && status === 'open' && distinct >= config.demandDistinctUsers
  if (opened) {
    db.prepare('UPDATE demands SET notified_at = ? WHERE demand_id = ?').run(Date.now(), demandId)
    void notify(service, {
      kind: 'demand',
      demand_id: demandId,
      domain: input.domain,
      operation: input.operation ?? null,
      key_text: input.keyText ?? null,
      distinct_users: distinct,
      signal: input.signal,
    })
  }
  return { demandId, distinct, opened }
}

/**
 * Upsert one error cluster and its per-user/day row.
 * @param service - the open database and its settings.
 * @param input - the cluster fields from the request.
 * @returns the cluster id.
 */
export function upsertCluster(
  service: InsightsService,
  input: {
    domain: 'iam' | 'iac' | 'iaa'
    algorithm?: string
    reason: string
    errorCode?: string
    catalogVersion?: number
    anonymousId: string
    at: number
  },
): string {
  const { db } = service
  const clusterId = hash([
    input.domain, input.algorithm ?? '', input.reason, input.errorCode ?? '', input.catalogVersion ?? '',
  ].join('|'))
  const existing = db.prepare('SELECT cluster_id FROM error_clusters WHERE cluster_id = ?').get(clusterId)
  if (existing === undefined) {
    db.prepare(`
      INSERT INTO error_clusters (cluster_id, domain, algorithm, reason, error_code, catalog_version, first_seen, last_seen, event_count, distinct_users)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0)
    `).run(
      clusterId, input.domain, input.algorithm ?? null, input.reason, input.errorCode ?? null,
      input.catalogVersion ?? null, input.at, input.at,
    )
  } else {
    db.prepare(`
      UPDATE error_clusters SET last_seen = ?, event_count = event_count + 1 WHERE cluster_id = ?
    `).run(input.at, clusterId)
  }
  db.prepare('INSERT OR IGNORE INTO cluster_users (cluster_id, anonymous_id, day) VALUES (?, ?, ?)')
    .run(clusterId, input.anonymousId, utcDay(input.at))
  const countRow = db.prepare('SELECT COUNT(DISTINCT anonymous_id) AS n FROM cluster_users WHERE cluster_id = ?')
    .get(clusterId)
  db.prepare('UPDATE error_clusters SET distinct_users = ? WHERE cluster_id = ?')
    .run(numberColumn(countRow, 'n'), clusterId)
  if (existing === undefined) {
    void notify(service, {
      kind: 'error-cluster',
      cluster_id: clusterId,
      domain: input.domain,
      algorithm: input.algorithm ?? null,
      reason: input.reason,
      error_code: input.errorCode ?? null,
    })
  }
  return clusterId
}

/** POST one notification payload; failures are logged, never reflected into the request. */
async function notify(service: InsightsService, payload: unknown): Promise<void> {
  const url = service.config.notificationWebhook.trim()
  if (url.length > 0) {
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      service.logger.warn(error)
    }
  }
  const owner = service.config.githubOwner.trim()
  const repo = service.config.githubRepo.trim()
  const token = process.env[service.config.githubTokenEnv] ?? ''
  if (owner.length === 0 || repo.length === 0 || token.length === 0) return
  const data = record(payload)
  const kind = typeof data?.['kind'] === 'string' ? data['kind'] : 'insight'
  const textField = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined
  const subject = kind === 'demand'
    ? textField(data?.['key_text']) ?? textField(data?.['demand_id']) ?? 'unknown'
    : textField(data?.['algorithm']) ?? textField(data?.['cluster_id']) ?? 'unknown'
  const title = kind === 'demand' ? `Algorithm demand: ${subject}` : `Algorithm error cluster: ${subject}`
  const labels = service.config.githubLabels.split(',').map(label => label.trim()).filter(Boolean)
  try {
    const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/issues`, {
      method: 'POST',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-github-api-version': '2022-11-28',
      },
      body: JSON.stringify({
        title,
        body: ['```json', JSON.stringify(payload, null, 2), '```'].join('\n'),
        ...labels.length === 0 ? {} : { labels },
      }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) service.logger.warn(`github issue creation failed (${response.status})`)
  } catch (error) {
    service.logger.warn(error)
  }
}
