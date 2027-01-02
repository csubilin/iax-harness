import { describe, expect, it } from 'vitest'
import { openDatabase } from '../src/schema.ts'
import type { Config, InsightsService } from '../src/index.ts'
import { ingestEvent } from '../src/ingest.ts'

/** One in-memory service with a silent logger. */
function service(demandDistinctUsers = 3): InsightsService {
  const config: Required<Config> = {
    database: ':memory:',
    filesDir: '',
    ingestTokenEnv: 'TEST_INGEST',
    adminTokenEnv: 'TEST_ADMIN',
    demandDistinctUsers,
    demandWindowDays: 30,
    retentionDays: 180,
    maxFileBytes: 1024 * 1024,
    maxSubmissionBytes: 1024 * 1024,
    ingestRequestsPerMinute: 120,
    adminRequestsPerMinute: 60,
    notificationWebhook: '',
    githubOwner: '',
    githubRepo: '',
    githubTokenEnv: 'GITHUB_TOKEN',
    githubLabels: 'algorithm-insights',
  }
  return { db: openDatabase(':memory:'), config, logger: { warn: () => {} } }
}

/** One content-free gap event. */
function gap(eventId: string, anonymousId: string, key: string): Record<string, unknown> {
  return {
    schema_version: 1,
    event_id: eventId,
    occurred_at: Date.now(),
    anonymous_id: anonymousId,
    session_id: 'session',
    domain: 'iam',
    tool: 'iam_algorithm_search',
    outcome: 'gap',
    reason: 'search-zero',
    query_sha256: key,
  }
}

/** Read the single demand row, when present. */
function demand(service: InsightsService): { distinct_users?: number; event_count?: number; notified_at?: number | null } | undefined {
  const row = service.db.prepare('SELECT * FROM demands').get()
  if (row === undefined) return undefined
  return {
    ...typeof row['distinct_users'] === 'number' ? { distinct_users: row['distinct_users'] } : {},
    ...typeof row['event_count'] === 'number' ? { event_count: row['event_count'] } : {},
    ...row['notified_at'] === null || typeof row['notified_at'] === 'number'
      ? { notified_at: row['notified_at'] }
      : {},
  }
}

describe('platform insights demand aggregation', () => {
  it('counts distinct users, not events', () => {
    const store = service()
    ingestEvent(store, gap('e1', 'user-a', 'volume'))
    ingestEvent(store, gap('e2', 'user-a', 'volume'))
    expect(demand(store)).toMatchObject({ distinct_users: 1, event_count: 2 })
    expect(demand(store)?.notified_at).toBeNull()
  })

  it('opens a demand when the distinct-user threshold is reached', () => {
    const store = service(3)
    ingestEvent(store, gap('e1', 'user-a', 'volume'))
    ingestEvent(store, gap('e2', 'user-b', 'volume'))
    expect(demand(store)?.notified_at).toBeNull()
    ingestEvent(store, gap('e3', 'user-c', 'volume'))
    expect(demand(store)?.distinct_users).toBe(3)
    expect(demand(store)?.notified_at).not.toBeNull()
  })

  it('ignores a duplicate event id', () => {
    const store = service()
    expect(ingestEvent(store, gap('same', 'user-a', 'volume'))).toBe(true)
    expect(ingestEvent(store, gap('same', 'user-a', 'volume'))).toBe(false)
    expect(demand(store)?.event_count).toBe(1)
  })

  it('groups identical keys across users', () => {
    const store = service()
    ingestEvent(store, gap('e1', 'user-a', 'volume boolean'))
    ingestEvent(store, gap('e2', 'user-b', 'volume boolean'))
    expect(demand(store)?.distinct_users).toBe(2)
  })
})
