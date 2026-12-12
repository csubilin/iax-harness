/**
 * Outcome-event validation and insertion for the platform insights service.
 * @module @deepseek-ai/dsh-platform-insights/src/ingest
 */

import { INSIGHTS_SCHEMA_VERSION } from '@deepseek-ai/dsh-insights-protocol'
import { hash, type InsightsService, upsertCluster, upsertDemand } from './aggregation.ts'
import { HttpError } from './http-error.ts'
import { requiredDomain, requiredString } from './validation.ts'


/**
 * Insert one outcome event and aggregate it.
 * @param service - the open database and its settings.
 * @param event - the validated outcome record.
 * @returns whether the event was new.
 */
export function ingestEvent(service: InsightsService, event: Record<string, unknown>): boolean {
  if (event['schema_version'] !== INSIGHTS_SCHEMA_VERSION) {
    throw new HttpError(400, `schema_version must be ${INSIGHTS_SCHEMA_VERSION}`)
  }
  const eventId = requiredString(event['event_id'], 'event_id')
  const anonymousId = requiredString(event['anonymous_id'], 'anonymous_id')
  const domain = requiredDomain(event['domain'])
  const tool = requiredString(event['tool'], 'tool')
  const outcome = event['outcome']
  const reason = requiredString(event['reason'], 'reason')
  if (outcome !== 'failure' && outcome !== 'refusal' && outcome !== 'gap') {
    throw new HttpError(400, 'outcome must be failure, refusal or gap')
  }
  const occurredAt = typeof event['occurred_at'] === 'number' ? event['occurred_at'] : Date.now()
  const algorithm = typeof event['algorithm'] === 'string' ? event['algorithm'] : undefined
  const operation = typeof event['operation'] === 'string' ? event['operation'] : undefined
  const errorCode = typeof event['error_code'] === 'string' ? event['error_code'] : undefined
  const errorName = typeof event['error_name'] === 'string' ? event['error_name'] : undefined
  const messageHash = typeof event['error_message_sha256'] === 'string' ? event['error_message_sha256'] : undefined
  const catalogVersion = typeof event['catalog_version'] === 'number' ? event['catalog_version'] : undefined
  const querySha = typeof event['query_sha256'] === 'string' ? event['query_sha256'] : undefined
  const result = service.db.prepare(`
    INSERT OR IGNORE INTO outcomes (
      event_id, received_at, occurred_at, anonymous_id, session_id, domain, tool, algorithm, operation,
      outcome, reason, error_name, error_code, error_message_sha256, catalog_version, algorithm_version,
      abi_version, query_sha256, query_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    eventId, Date.now(), occurredAt, anonymousId,
    typeof event['session_id'] === 'string' ? event['session_id'] : '',
    domain, tool, algorithm ?? null, operation ?? null, outcome, reason,
    errorName ?? null, errorCode ?? null, messageHash ?? null,
    catalogVersion ?? null,
    typeof event['algorithm_version'] === 'number' ? event['algorithm_version'] : null,
    typeof event['abi_version'] === 'number' ? event['abi_version'] : null,
    querySha ?? null,
    typeof event['query_text'] === 'string' ? event['query_text'] : null,
  )
  if (result.changes === 0) return false
  if (outcome === 'gap') {
    upsertDemand(service, {
      domain,
      ...operation === undefined ? {} : { operation },
      keySha: querySha ?? hash(algorithm ?? `${domain}:unknown`),
      ...typeof event['query_text'] === 'string' ? { keyText: event['query_text'] } : {},
      signal: reason,
      anonymousId,
      at: occurredAt,
    })
  } else {
    upsertCluster(service, {
      domain,
      ...algorithm === undefined ? {} : { algorithm },
      reason,
      ...errorCode === undefined ? {} : { errorCode },
      ...catalogVersion === undefined ? {} : { catalogVersion },
      anonymousId,
      at: occurredAt,
    })
  }
  return true
}
