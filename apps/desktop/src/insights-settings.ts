/** Desktop-owned shared insights host settings, stored outside the Harness profile. */

import { readFileSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { InsightsSettings, InsightsSettingsFailure } from './insights-settings-contract.ts'

export type { InsightsSettings, InsightsSettingsFailure, InsightsSettingsSaveResult } from './insights-settings-contract.ts'

/** Values shown before the user configures a host or when the file cannot be read. */
export const EMPTY_INSIGHTS_SETTINGS: InsightsSettings = {
  endpoint: '', token: '', enabled: false, aggregateSignals: false,
}

/** The settings file location under Electron userData, independent of DSH_HOME. */
export function insightsSettingsPath(userData: string): string {
  return join(userData, 'desktop', 'insights.json')
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Keep only the known fields, with stable types. */
function normalize(value: unknown): InsightsSettings {
  if (!record(value)) return EMPTY_INSIGHTS_SETTINGS
  return {
    endpoint: typeof value['endpoint'] === 'string' ? value['endpoint'].trim().replace(/\/+$/u, '') : '',
    token: typeof value['token'] === 'string' ? value['token'].trim() : '',
    enabled: value['enabled'] === true,
    aggregateSignals: value['aggregateSignals'] === true,
  }
}

/** Parse a file body; unreadable or malformed content falls back to defaults. */
function parse(raw: string): InsightsSettings {
  try {
    return normalize(JSON.parse(raw) as unknown)
  } catch {
    return EMPTY_INSIGHTS_SETTINGS
  }
}

/** Read settings synchronously for the Host child environment. */
export function readInsightsSettingsSync(userData: string): InsightsSettings {
  try {
    return parse(readFileSync(insightsSettingsPath(userData), 'utf8'))
  } catch {
    return EMPTY_INSIGHTS_SETTINGS
  }
}

/** Read settings for the settings window. */
export async function readInsightsSettings(userData: string): Promise<InsightsSettings> {
  try {
    return parse(await readFile(insightsSettingsPath(userData), 'utf8'))
  } catch {
    return EMPTY_INSIGHTS_SETTINGS
  }
}

/** Validate one untrusted settings value at the IPC boundary. */
export function validateInsightsSettings(value: unknown):
  | { ok: true; settings: InsightsSettings }
  | { ok: false; field: InsightsSettingsFailure } {
  if (!record(value)) return { ok: false, field: 'endpoint' }
  const settings = normalize(value)
  if (settings.enabled) {
    if (settings.endpoint.length === 0) return { ok: false, field: 'endpoint' }
    try {
      const url = new URL(settings.endpoint)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, field: 'endpoint' }
      if (url.username.length > 0 || url.password.length > 0) return { ok: false, field: 'endpoint' }
    } catch {
      return { ok: false, field: 'endpoint' }
    }
    if (settings.token.length === 0) return { ok: false, field: 'token' }
  }
  return { ok: true, settings }
}

/** Persist settings atomically; the file is user-private. */
export async function saveInsightsSettings(userData: string, settings: InsightsSettings): Promise<void> {
  const path = insightsSettingsPath(userData)
  await mkdir(join(userData, 'desktop'), { recursive: true, mode: 0o700 })
  await withFileLock(path, async () => {
    await writeFileAtomic(path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
  })
}

/**
 * Environment the Host child needs to use these settings without a profile edit.
 * Empty when sharing is off; the reporter treats `IAX_INSIGHTS_*` as overrides.
 */
export function insightsEnvironment(settings: InsightsSettings): NodeJS.ProcessEnv {
  if (!settings.enabled || settings.endpoint.length === 0) return {}
  return {
    IAX_INSIGHTS_ENDPOINT: settings.endpoint,
    IAX_INSIGHTS_ENABLED: 'true',
    IAX_INSIGHTS_INGEST_TOKEN: settings.token,
    IAX_INSIGHTS_AGGREGATE: settings.aggregateSignals ? 'true' : 'false',
  }
}
