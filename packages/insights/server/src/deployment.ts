/**
 * One deployment file for the shared backend. It carries the reporter's ingest
 * settings and both server tokens, so a terminal needs no `IAX_INSIGHTS_*`
 * variables. Explicit environment variables still win over the file.
 * @module @deepseek-ai/dsh-platform-insights/src/deployment
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Settings read from `<DSH_HOME>/platform-insights/deployment.json`. */
export interface InsightsDeployment {
  endpoint?: string
  enabled?: boolean
  aggregateSignals?: boolean
  ingestToken?: string
  adminToken?: string
}

/**
 * The default deployment file path for one harness home.
 * @param home - the harness home directory.
 * @returns the deployment file path.
 */
export function deploymentFile(home: string): string {
  return join(home, 'platform-insights', 'deployment.json')
}

/** One trimmed non-empty string, or undefined. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Read the deployment file. A missing file is the normal environment-only
 * deployment; any other read or parse failure is warned once and ignored.
 * @param home - the harness home.
 * @param logger - host logger for a malformed file.
 * @returns settings present in the file.
 */
export function readInsightsDeployment(
  home: string,
  logger?: { warn: (error: unknown) => void },
): InsightsDeployment {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(deploymentFile(home), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger?.warn(error)
    return {}
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const raw = parsed as Record<string, unknown>
  const endpoint = text(raw.endpoint)
  const ingestToken = text(raw.ingestToken)
  const adminToken = text(raw.adminToken)
  return {
    ...endpoint === undefined ? {} : { endpoint },
    ...typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {},
    ...typeof raw.aggregateSignals === 'boolean' ? { aggregateSignals: raw.aggregateSignals } : {},
    ...ingestToken === undefined ? {} : { ingestToken },
    ...adminToken === undefined ? {} : { adminToken },
  }
}

/**
 * Publish file settings as environment overrides. A variable already set in
 * the environment is left alone. An endpoint without an `enabled` field turns
 * delivery on, so the file only has to name the server and tokens.
 * @param deployment - settings read from the file.
 * @param ingestTokenEnv - the server row's ingest token variable.
 * @param adminTokenEnv - the server row's admin token variable.
 */
export function applyInsightsDeployment(
  deployment: InsightsDeployment,
  ingestTokenEnv = 'IAX_INSIGHTS_INGEST_TOKEN',
  adminTokenEnv = 'IAX_INSIGHTS_ADMIN_TOKEN',
): void {
  const fill = (name: string, value: string | undefined): void => {
    const current = process.env[name]
    if (value === undefined || (current !== undefined && current.trim().length > 0)) return
    process.env[name] = value
  }
  fill('IAX_INSIGHTS_ENDPOINT', deployment.endpoint)
  let enabled: string | undefined
  if (deployment.enabled !== undefined) enabled = String(deployment.enabled)
  else if (deployment.endpoint !== undefined) enabled = 'true'
  fill('IAX_INSIGHTS_ENABLED', enabled)
  fill('IAX_INSIGHTS_AGGREGATE', deployment.aggregateSignals === undefined
    ? undefined
    : String(deployment.aggregateSignals))
  fill(ingestTokenEnv, deployment.ingestToken)
  if (ingestTokenEnv !== 'IAX_INSIGHTS_INGEST_TOKEN') fill('IAX_INSIGHTS_INGEST_TOKEN', deployment.ingestToken)
  fill(adminTokenEnv, deployment.adminToken)
}
