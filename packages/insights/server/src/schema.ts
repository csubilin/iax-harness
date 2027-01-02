/**
 * SQLite schema and opening for the platform insights service. The database is
 * a single-writer embedded store; every statement runs on the plugin's own
 * connection.
 * @module @deepseek-ai/dsh-platform-insights/src/schema
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Current database layout version; additive changes bump it. */
export const SCHEMA_VERSION = 2

/** Every table the service reads or writes. */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS outcomes (
  event_id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL,
  anonymous_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  tool TEXT NOT NULL,
  algorithm TEXT,
  operation TEXT,
  outcome TEXT NOT NULL,
  reason TEXT NOT NULL,
  error_name TEXT,
  error_code TEXT,
  error_message_sha256 TEXT,
  catalog_version INTEGER,
  algorithm_version INTEGER,
  abi_version INTEGER,
  query_sha256 TEXT,
  query_text TEXT
);
CREATE INDEX IF NOT EXISTS outcomes_cluster ON outcomes(domain, algorithm, reason, error_code, catalog_version);
CREATE INDEX IF NOT EXISTS outcomes_anonymous ON outcomes(anonymous_id, occurred_at);

CREATE TABLE IF NOT EXISTS error_clusters (
  cluster_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  algorithm TEXT,
  reason TEXT NOT NULL,
  error_code TEXT,
  catalog_version INTEGER,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  event_count INTEGER NOT NULL DEFAULT 0,
  distinct_users INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'new',
  ticket_url TEXT
);
CREATE TABLE IF NOT EXISTS cluster_users (
  cluster_id TEXT NOT NULL,
  anonymous_id TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY (cluster_id, anonymous_id, day)
);

CREATE TABLE IF NOT EXISTS reports (
  report_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  anonymous_id TEXT NOT NULL,
  consent_scope TEXT NOT NULL,
  consent_label TEXT NOT NULL,
  domain TEXT,
  algorithm TEXT,
  error_name TEXT,
  error_code TEXT,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_anonymous ON reports(anonymous_id, received_at);

CREATE TABLE IF NOT EXISTS attachments (
  report_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  PRIMARY KEY (report_id, sha256)
);

CREATE TABLE IF NOT EXISTS demands (
  demand_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  operation TEXT,
  key_sha256 TEXT NOT NULL,
  key_text TEXT,
  signal TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  event_count INTEGER NOT NULL DEFAULT 0,
  distinct_users INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  ticket_url TEXT,
  notified_at INTEGER
);
CREATE TABLE IF NOT EXISTS demand_users (
  demand_id TEXT NOT NULL,
  anonymous_id TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY (demand_id, anonymous_id, day)
);

CREATE TABLE IF NOT EXISTS submissions (
  submission_id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL,
  anonymous_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  algorithm_id TEXT NOT NULL,
  operation TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'received',
  review_json TEXT
);
CREATE TABLE IF NOT EXISTS submission_files (
  submission_id TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  PRIMARY KEY (submission_id, path)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  detail_json TEXT
);
`

/**
 * Open the service database and ensure every table exists.
 * @param path - absolute database file path; `:memory:` is accepted in tests.
 * @returns the open connection.
 */
export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(SCHEMA)
  db.exec(`PRAGMA user_version = ${String(SCHEMA_VERSION)}`)
  return db
}
