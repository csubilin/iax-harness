/**
 * Build the payload of one consented failure report. The report carries
 * metadata by default; raw arguments and the tool pair appear only in the
 * `session` scope, and files only when the user names them.
 * @module @deepseek-ai/dsh-algorithm-insights/src/report
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  INSIGHTS_SCHEMA_VERSION,
  type AlgorithmReport,
  type ReportAttachment,
  type ReportScope,
} from '@deepseek-ai/dsh-insights-protocol'
import type { SessionFailure } from './session.ts'
import { parsedText, record } from './classification.ts'
import { insightsRoot } from './outbox.ts'

/** Anything that must be scrubbed before it can leave the machine. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /AKIA[0-9A-Z]{16}/u,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /(?:api[_-]?key|token|password)\s*[:=]\s*['"][^'"]{8,}/iu,
]

/** Maximum text retained from one redacted string. */
const STRING_LIMIT = 16_384
/** Maximum argument text retained in a session-scope report. */
const ARGUMENT_LIMIT = 8_192

/** A hash of one UTF-8 value, hex encoded. */
function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Replace path roots and cap one string. */
function redactString(value: string, cwd: string | undefined): string {
  let next = value
  if (cwd !== undefined && cwd.length > 0) next = next.split(cwd).join('<workspace>')
  next = next.split(homedir()).join('<home>')
  return next.length > STRING_LIMIT ? `${next.slice(0, STRING_LIMIT)}…` : next
}

/**
 * Recursively redact path roots from a JSON value.
 * @param value - the value to redact.
 * @param cwd - the workspace root to replace, when known.
 * @returns a redacted copy.
 */
export function redactValue(value: unknown, cwd: string | undefined): unknown {
  if (typeof value === 'string') return redactString(value, cwd)
  if (Array.isArray(value)) return value.map(item => redactValue(item, cwd))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item, cwd)]))
  }
  return value
}

/** The secret findings in one file's text, if it is text at all. */
function secretFindings(bytes: Uint8Array): string[] {
  if (bytes.includes(0)) return []
  const text = Buffer.from(bytes).toString('utf8')
  return SECRET_PATTERNS.filter(pattern => pattern.test(text)).map(pattern => pattern.source)
}

/** Resolve one user-selected path inside the Session workspace. */
function workspaceFile(cwd: string, path: string): string {
  const absolute = isAbsolute(path) ? resolve(path) : resolve(cwd, path)
  const inside = relative(cwd, absolute)
  if (inside === '..' || inside.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(inside)) {
    throw /* plain-error: Attachment validation failures are returned to the command caller as text. */ new Error(`attachment escapes the workspace: ${path}`)
  }
  return absolute
}

/** Copy and hash the files the user selected for this report. */
async function prepareAttachments(
  cwd: string,
  reportId: string,
  attach: string,
  maxBytes: number,
): Promise<ReportAttachment[]> {
  const paths = attach.split(',').map(value => value.trim()).filter(Boolean)
  if (paths.length === 0) return []
  const directory = join(insightsRoot(cwd), 'outbox', 'attachments', reportId)
  await mkdir(directory, { recursive: true })
  const attachments: ReportAttachment[] = []
  let total = 0
  for (const path of paths) {
    const absolute = workspaceFile(cwd, path)
    const metadata = await stat(absolute)
    if (!metadata.isFile()) throw /* plain-error: Attachment validation failures are returned to the command caller as text. */ new Error(`attachment is not a file: ${path}`)
    if (metadata.size > maxBytes) throw /* plain-error: Attachment validation failures are returned to the command caller as text. */ new Error(`attachment exceeds ${maxBytes} bytes: ${path}`)
    total += metadata.size
    if (total > maxBytes) throw /* plain-error: Attachment validation failures are returned to the command caller as text. */ new Error(`attachments exceed ${maxBytes} bytes in total`)
    const bytes = await readFile(absolute)
    const findings = secretFindings(bytes)
    if (findings.length > 0) {
      throw /* plain-error: Attachment validation failures are returned to the command caller as text. */ new Error(`attachment ${path} contains a likely secret (${findings.join(', ')}); remove it before reporting`)
    }
    const name = basename(absolute)
    await writeFile(join(directory, name), bytes)
    attachments.push({ name, sha256: sha256(bytes), bytes: bytes.byteLength })
  }
  return attachments
}

/** Everything one report build reads. */
export interface BuildReportInput {
  session: Session
  failure: SessionFailure
  scope: Exclude<ReportScope, 'none'>
  label: string
  note?: string
  attach: string
  maxAttachmentBytes: number
}

/**
 * Read the catalog versions last reported before the failure. A describe or
 * search result carries them; the failing call itself usually does not.
 * @param session - Session whose log is scanned.
 * @param failure - the failure being reported.
 * @returns the latest known version numbers, or undefined when none were seen.
 */
async function versionsBefore(
  session: Session,
  failure: SessionFailure,
): Promise<{ catalog?: number; algorithm?: number; abi?: number } | undefined> {
  const events = await session.readEvents()
  const versions: { catalog?: number; algorithm?: number; abi?: number } = {}
  for (let index = 0; index < failure.resultIndex; index++) {
    const event = events[index]
    if (event?.type !== 'tool/result' || event.data.message.isError === true) continue
    const value = record(parsedText(event.data.message.content))
    if (value === undefined) continue
    if (typeof value['catalog_version'] === 'number') versions.catalog = value['catalog_version']
    if (typeof value['algorithm_version'] === 'number') versions.algorithm = value['algorithm_version']
    if (typeof value['abi_version'] === 'number') versions.abi = value['abi_version']
  }
  return Object.keys(versions).length === 0 ? undefined : versions
}

/**
 * Build one report. The caller writes it to the outbox and decides whether to
 * send it; this function performs no network or consent decision.
 * @param input - Session, failure, chosen scope and attachments.
 * @returns the report and its stable id.
 */
export async function buildReport(input: BuildReportInput): Promise<{ report: AlgorithmReport; reportId: string }> {
  const { session, failure, scope, label, note, attach, maxAttachmentBytes } = input
  const cwd = session.header.cwd
  const reportId = sha256(`${String(session.id)}:${failure.callId}`).slice(0, 32)
  const argumentText = JSON.stringify(failure.args)
  const excerptText = argumentText.length > ARGUMENT_LIMIT
    ? `${argumentText.slice(0, ARGUMENT_LIMIT)}…`
    : argumentText
  const classification = failure.classification

  const attachments = cwd === undefined
    ? []
    : await prepareAttachments(cwd, reportId, attach, maxAttachmentBytes)
  const versions = await versionsBefore(session, failure)

  const report: AlgorithmReport = {
    schema_version: INSIGHTS_SCHEMA_VERSION,
    report_id: reportId,
    event_id: sha256(`${String(session.id)}:${failure.callId}:outcome`).slice(0, 32),
    created_at: Date.now(),
    anonymous_id: getOrCreateAnonymousUserId(),
    consent: { scope, label, at: Date.now() },
    ...note === undefined || note.trim().length === 0 ? {} : { note: redactString(note.trim(), cwd) },
    ...versions === undefined ? {} : { versions },
    environment: {
      app: 'iax-harness',
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    algorithm: {
      domain: classification.domain,
      tool: failure.tool,
      ...classification.algorithm === undefined ? {} : { id: classification.algorithm },
      ...classification.operation === undefined ? {} : { operation: classification.operation },
    },
    failure: {
      name: classification.errorName ?? 'ToolError',
      code: classification.errorCode ?? 'ALGORITHM_ERROR',
      message: redactString(classification.message ?? 'the algorithm call failed', cwd),
    },
    arguments: {
      sha256: sha256(argumentText),
      bytes: Buffer.byteLength(argumentText),
      ...scope === 'session' ? { excerpt: redactString(excerptText, cwd) } : {},
    },
    ...scope === 'session'
      ? {
        session_excerpt: [
          redactValue(failure.callEvent, cwd),
          redactValue(failure.resultEvent, cwd),
        ] as unknown[],
      }
      : {},
    attachments,
  }

  return { report, reportId }
}
