/**
 * Local outbox and delivery for algorithm insights. Files are the durable
 * queue: a failed upload leaves them in place, and the next flush retries the
 * same records under the same ids.
 * @module @deepseek-ai/dsh-algorithm-insights/src/outbox
 */

import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type {
  AlgorithmDemand,
  AlgorithmOutcomeEvent,
  AlgorithmReport,
  AlgorithmSubmission,
} from '@deepseek-ai/dsh-insights-protocol'

/** Deployment delivery settings read by the reporter. */
export interface DeliveryConfig {
  endpoint?: string
  enabled?: boolean
  ingestToken?: string
}

/**
 * The outbox root for one workspace.
 * @param cwd - Session workspace, or undefined for the harness home.
 * @returns the absolute insights directory.
 */
export function insightsRoot(cwd: string | undefined): string {
  if (cwd !== undefined && cwd.length > 0) return join(cwd, '.iax', 'insights')
  return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'algorithm-insights')
}

/** Write one JSON document, creating its parent directory. */
async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/**
 * Append one event to the workspace's JSONL outbox.
 * @param cwd - Session workspace, or undefined for the harness home.
 * @param event - the outcome event to append.
 */
export async function appendEvent(cwd: string | undefined, event: AlgorithmOutcomeEvent): Promise<void> {
  const file = join(insightsRoot(cwd), 'outbox', 'events.jsonl')
  await mkdir(dirname(file), { recursive: true })
  await appendFile(file, `${JSON.stringify(event)}\n`, 'utf8')
}

/**
 * Persist one report.
 * @param cwd - Session workspace, or undefined for the harness home.
 * @param report - the report to write.
 * @returns the absolute path of the written report.
 */
export async function writeReportFile(cwd: string | undefined, report: AlgorithmReport): Promise<string> {
  const path = join(insightsRoot(cwd), 'outbox', 'reports', `${report.report_id}.json`)
  await writeJson(path, report)
  return path
}

/**
 * Persist one explicit demand.
 * @param cwd - Session workspace, or undefined for the harness home.
 * @param demand - the demand to write.
 * @returns the absolute path of the written demand.
 */
export async function writeDemandFile(cwd: string | undefined, demand: AlgorithmDemand): Promise<string> {
  const path = join(insightsRoot(cwd), 'outbox', 'demands', `${demand.demand_id}.json`)
  await writeJson(path, demand)
  return path
}

/**
 * Persist one submission manifest.
 * @param cwd - Session workspace, or undefined for the harness home.
 * @param submission - the submission to write.
 * @returns the absolute path of the written submission.
 */
export async function writeSubmissionFile(
  cwd: string | undefined,
  submission: AlgorithmSubmission,
): Promise<string> {
  const path = join(insightsRoot(cwd), 'outbox', 'submissions', `${submission.submission_id}.json`)
  await writeJson(path, submission)
  return path
}

/** Read one boolean environment override, or undefined when unset. */
function environmentFlag(name: string): boolean | undefined {
  const value = process.env[name]
  if (value === undefined) return undefined
  return value === '1' || value.toLowerCase() === 'true'
}

/**
 * The endpoint with no trailing slash, or undefined when delivery is off.
 * The Desktop shell can supply the deployment settings through the environment
 * instead of the profile row: `IAX_INSIGHTS_ENDPOINT` names the ingest base and
 * `IAX_INSIGHTS_ENABLED=true` turns delivery on.
 */
function deliveryEndpoint(config: DeliveryConfig): string | undefined {
  if (config.enabled !== true && environmentFlag('IAX_INSIGHTS_ENABLED') !== true) return undefined
  const endpoint = config.endpoint?.trim() || process.env.IAX_INSIGHTS_ENDPOINT?.trim() || ''
  if (endpoint.length === 0) return undefined
  return endpoint.replace(/\/+$/u, '')
}

/** The write-only ingest token, from configuration or the deployment environment. */
function ingestToken(config: DeliveryConfig): string {
  return config.ingestToken?.trim() || process.env.IAX_INSIGHTS_INGEST_TOKEN || ''
}

/** POST one JSON document; true only for a 2xx answer. */
async function postJson(config: DeliveryConfig, path: string, body: unknown): Promise<boolean> {
  const endpoint = deliveryEndpoint(config)
  const token = ingestToken(config)
  if (endpoint === undefined || token.length === 0) return false
  try {
    const response = await fetch(`${endpoint}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    return response.ok
  } catch {
    return false
  }
}

/**
 * Send the workspace's queued outcome events. The file is renamed before it is
 * read, so events appended during the request survive into the next flush.
 * @param cwd - Session workspace, or undefined for the harness-home outbox.
 * @param config - delivery settings.
 * @returns the number of events accepted by the server.
 */
export async function flushEvents(cwd: string | undefined, config: DeliveryConfig): Promise<number> {
  const endpoint = deliveryEndpoint(config)
  if (endpoint === undefined || ingestToken(config).length === 0) return 0
  const file = join(insightsRoot(cwd), 'outbox', 'events.jsonl')
  const sending = `${file}.sending`
  try {
    await rename(file, sending)
  } catch {
    return 0
  }
  let accepted = 0
  let lines: string[] = []
  try {
    const text = await readFile(sending, 'utf8')
    lines = text.split('\n').map(line => line.trim()).filter(Boolean)
    const events = lines.flatMap((line) => {
      try {
        return [JSON.parse(line) as unknown]
      } catch {
        return []
      }
    })
    for (let index = 0; index < events.length; index += 50) {
      const batch = events.slice(index, index + 50)
      if (!await postJson(config, '/events', { events: batch })) break
      accepted += batch.length
    }
  } finally {
    const remaining = lines.slice(accepted)
    if (remaining.length > 0) {
      await mkdir(dirname(file), { recursive: true })
      await appendFile(file, `${remaining.join('\n')}\n`, 'utf8')
    }
    try {
      await unlink(sending)
    } catch (_error) {
      // The sending file is already gone; nothing to repair.
    }
  }
  return accepted
}

/** PUT one raw file; true only for a 2xx answer. */
async function putFile(config: DeliveryConfig, path: string, bytes: Uint8Array): Promise<boolean> {
  const endpoint = deliveryEndpoint(config)
  const token = ingestToken(config)
  if (endpoint === undefined || token.length === 0) return false
  try {
    const body = new Uint8Array(bytes.byteLength)
    body.set(bytes)
    const response = await fetch(`${endpoint}${path}`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        authorization: `Bearer ${token}`,
      },
      body: body.buffer,
      signal: AbortSignal.timeout(60_000),
    })
    return response.ok
  } catch {
    return false
  }
}

/**
 * Upload one consented report and its selected files.
 * @param config - delivery settings.
 * @param report - the report to upload.
 * @param cwd - Session workspace, or undefined for the harness-home outbox.
 * @returns true when the report and every listed file were accepted.
 */
export async function uploadReport(
  config: DeliveryConfig,
  report: AlgorithmReport,
  cwd: string | undefined,
): Promise<boolean> {
  if (!await postJson(config, '/reports', { report })) return false
  for (const attachment of report.attachments) {
    let bytes: Buffer
    try {
      bytes = await readFile(join(insightsRoot(cwd), 'outbox', 'attachments', report.report_id, attachment.name))
    } catch {
      return false
    }
    const path = `/reports/files?id=${encodeURIComponent(report.report_id)}`
      + `&sha256=${encodeURIComponent(attachment.sha256)}`
      + `&name=${encodeURIComponent(attachment.name)}`
    if (!await putFile(config, path, bytes)) return false
  }
  return true
}

/**
 * Upload one explicit demand.
 * @param config - delivery settings.
 * @param demand - the demand to upload.
 * @returns true when the server accepted it.
 */
export async function uploadDemand(config: DeliveryConfig, demand: AlgorithmDemand): Promise<boolean> {
  return postJson(config, '/demands', { demand })
}

/**
 * Upload one submission manifest and its files.
 * @param config - delivery settings.
 * @param submission - the submission to upload.
 * @param cwd - Session workspace, or undefined for the harness-home outbox.
 * @returns true when the manifest and every listed file were accepted.
 */
export async function uploadSubmission(
  config: DeliveryConfig,
  submission: AlgorithmSubmission,
  cwd: string | undefined,
): Promise<boolean> {
  if (!await postJson(config, '/submissions', { submission })) return false
  for (const file of submission.files) {
    let bytes: Buffer
    try {
      bytes = await readFile(join(insightsRoot(cwd), 'outbox', 'submissions', submission.submission_id, 'files', file.path))
    } catch {
      return false
    }
    const path = `/submissions/files?id=${encodeURIComponent(submission.submission_id)}`
      + `&path=${encodeURIComponent(file.path)}`
      + `&sha256=${encodeURIComponent(file.sha256)}`
    if (!await putFile(config, path, bytes)) return false
  }
  return true
}
