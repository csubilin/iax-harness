/**
 * Algorithm insights reporter: classifies algorithm tool outcomes, keeps a
 * local outbox, registers the model-facing `algorithm_report` tool and the
 * user-facing report/request/submit commands. Every upload has a recorded user
 * decision: a question answer for the tool, a typed command for the commands.
 * @module @deepseek-ai/dsh-algorithm-insights
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import {
  INSIGHTS_SCHEMA_VERSION,
  normalizeDemandKey,
  REPORT_SCOPE_LABELS,
  type AlgorithmDemand,
  type AlgorithmOutcomeEvent,
  type AlgorithmSubmission,
  type ReportScope,
} from '@deepseek-ai/dsh-insights-protocol'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { classifyToolResult, isReportable, type ReportableClassification } from './classification.ts'
import {
  appendEvent,
  flushEvents,
  uploadDemand,
  uploadReport,
  uploadSubmission,
  writeDemandFile,
  writeReportFile,
  writeSubmissionFile,
  type DeliveryConfig,
} from './outbox.ts'
import { buildReport } from './report.ts'
import { findConsent, findLastFailure } from './session.ts'
import { packageSubmission, validateSubmission } from './submission.ts'

/** Reporter configuration; all fields have safe local defaults. */
export interface Config {
  /** Ingest base URL, such as `https://insights.example.com/insights/v1`; empty disables delivery. */
  endpoint?: string
  /** Whether consented uploads and aggregate signals may use the network. */
  enabled?: boolean
  /** Whether content-free gap/failure events may be queued for upload. */
  aggregateSignals?: boolean
  /** Largest single attachment or attachment total, in bytes. */
  maxAttachmentBytes?: number
}

/** Runtime schema for one reporter row. */
export const Config: z<Config> = z.object({
  endpoint: z.string().default(''),
  enabled: z.boolean().default(false),
  aggregateSignals: z.boolean().default(false),
  maxAttachmentBytes: z.number().step(1).min(1024).max(100 * 1024 * 1024).default(50 * 1024 * 1024),
})

export const name = 'algorithm-insights'
export const inject = ['tools', 'commands']

/** Default attachment ceiling when a caller builds a report without config. */
const DEFAULT_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024

/** Stable hash for ids and hashes in records. */
function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Automatic content-free signals, with the Desktop shell's environment override. */
function aggregateSignalsOf(config: Config): boolean {
  const override = process.env.IAX_INSIGHTS_AGGREGATE
  if (override !== undefined) return override === '1' || override.toLowerCase() === 'true'
  return config.aggregateSignals === true
}

/** Delivery settings resolved from one row. */
function deliveryOf(config: Config): DeliveryConfig {
  return {
    ...config.endpoint === undefined ? {} : { endpoint: config.endpoint },
    ...config.enabled === undefined ? {} : { enabled: config.enabled },
  }
}

/** Split one command's raw input into whitespace-separated tokens. */
function tokensOf(rawInput: string): string[] {
  return rawInput.trim().split(/\s+/u).filter(Boolean)
}

/** The token after one flag, when present. */
function valueAfter(tokens: readonly string[], flag: string): string | undefined {
  const index = tokens.indexOf(flag)
  return index === -1 ? undefined : tokens[index + 1]
}

/** A stable id for one outcome event. */
function outcomeEvent(
  exec: { name: string; callId: string; arguments: unknown },
  sessionId: string,
  classification: ReportableClassification,
): AlgorithmOutcomeEvent {
  const session = sessionId
  const eventId = sha256(`${session}:${exec.callId}:${classification.outcome}`).slice(0, 32)
  const message = classification.message ?? ''
  return {
    schema_version: INSIGHTS_SCHEMA_VERSION,
    event_id: eventId,
    occurred_at: Date.now(),
    anonymous_id: getOrCreateAnonymousUserId(),
    session_id: session,
    domain: classification.domain,
    tool: exec.name,
    ...classification.algorithm === undefined ? {} : { algorithm: classification.algorithm },
    ...classification.operation === undefined ? {} : { operation: classification.operation },
    outcome: classification.outcome,
    reason: classification.reason,
    ...classification.errorName === undefined ? {} : { error_name: classification.errorName },
    ...classification.errorCode === undefined ? {} : { error_code: classification.errorCode },
    ...message.length === 0 ? {} : { error_message_sha256: sha256(message) },
    ...classification.queryText === undefined
      ? {}
      : { query_sha256: sha256(classification.queryText) },
  }
}

/** The model-facing report tool. */
function algorithmReportTool(config: Config) {
  return defineTool({
    name: 'algorithm_report',
    description:
      'Report one failed IAX algorithm call to the platform. Call this only after ask_user_question returned a scope, '
      + 'and pass the scope the user chose: "Upload minimal report (metadata only)" → minimal, '
      + '"Upload with this session excerpt" → session, "Save locally only" → local, "Do not report" → none. '
      + 'Never call this tool before the user answers. Missing inputs, invalid arguments, unknown ids and zero-result '
      + 'searches are not failures; do not report them here. The tool refuses without a recorded matching answer.',
    parameters: {
      scope: { type: 'string', required: true, description: 'One of minimal, session, local, none.' },
      note: { type: 'string', description: 'Optional remark the user wants attached.' },
      attach: {
        type: 'string',
        description: 'Comma-separated workspace-relative files the user explicitly selected; omit for none.',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const scope = args.scope
      if (scope !== 'minimal' && scope !== 'session' && scope !== 'local' && scope !== 'none') {
        throw new ToolArgsError([`scope must be minimal, session, local or none; received ${JSON.stringify(args.scope)}`])
      }
      const agent = exec.agent
      if (agent === undefined) throw /* plain-error: The command reporter converts this invariant failure into a command result. */ new Error('algorithm_report requires a live Session')
      const session = agent.session
      const failure = await findLastFailure(session)
      if (failure === undefined) {
        return { ok: false, refused: 'No algorithm failure was found in this Session to report.' }
      }
      const consent = await findConsent(session, failure, scope)
      if (consent === undefined) {
        return {
          ok: false,
          refused: 'No recorded ask_user_question answer matches this scope. Ask the user first, then call '
            + `algorithm_report with one of ${Object.values(REPORT_SCOPE_LABELS).join(' / ')}.`,
        }
      }
      if (scope === 'none') {
        return { ok: true, reported: false, scope, label: consent.label }
      }
      const { report, reportId } = await buildReport({
        session,
        failure,
        scope,
        label: consent.label,
        ...args.note === undefined ? {} : { note: args.note },
        attach: args.attach ?? '',
        maxAttachmentBytes: config.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES,
      })
      const path = await writeReportFile(session.header.cwd, report)
      const uploaded = scope === 'local' ? false : await uploadReport(deliveryOf(config), report, session.header.cwd)
      return { ok: true, reported: true, report_id: reportId, path, scope, uploaded }
    },
  })
}

/**
 * Register the reporter's tool, its Session observer, its delivery timer and the
 * three user commands.
 * @param ctx - Host context with the tool and command registries.
 * @param config - delivery and attachment settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const delivery = deliveryOf(config)
  const workspaces = new Set<string>()

  ctx.tools.register(algorithmReportTool(config))

  ctx.on('tools/result', (exec, result) => {
    const agent = exec.agent
    if (agent === undefined) return
    const classification = classifyToolResult(exec.name, exec.arguments, result)
    if (classification === undefined || !isReportable(classification)) return
    const session = agent.session
    const cwd = session.header.cwd
    workspaces.add(cwd ?? '')
    const event = outcomeEvent(
      { name: exec.name, callId: String(exec.callId), arguments: exec.arguments },
      String(session.id),
      classification,
    )
    void appendEvent(cwd, event)
      // Read at use time: the shared backend loads its deployment file after
      // this row applies, and the environment is how the two rows meet.
      .then(() => aggregateSignalsOf(config) ? flushEvents(cwd, delivery) : 0)
      .catch((error: unknown) => { ctx.logger.warn(error) })
  })

  ctx.effect(() => {
    const timer = setInterval(() => {
      if (!aggregateSignalsOf(config)) return
      for (const cwd of workspaces) {
        void flushEvents(cwd.length === 0 ? undefined : cwd, delivery)
          .catch((error: unknown) => { ctx.logger.warn(error) })
      }
    }, 30_000)
    return () => { clearInterval(timer) }
  }, 'algorithm-insights: delivery timer')

  ctx.commands.register({
    name: 'algorithm-report',
    description: 'Save or upload a report for the last failed algorithm call',
    input: { hint: '[--upload] [--attach <path>]' },
    recordInput: false,
    async handler(invocation: CommandInvocation): Promise<CommandResult> {
      const tokens = tokensOf(invocation.rawInput)
      const upload = tokens.includes('--upload')
      const attach = valueAfter(tokens, '--attach') ?? ''
      const session = invocation.agent.session
      const failure = await findLastFailure(session)
      if (failure === undefined) {
        return { kind: 'error', text: 'No algorithm failure was found in this Session.' }
      }
      const scope: Exclude<ReportScope, 'none'> = upload ? 'minimal' : 'local'
      const { report, reportId } = await buildReport({
        session,
        failure,
        scope,
        label: upload ? 'User command: upload minimal report' : 'User command: save locally',
        attach,
        maxAttachmentBytes: config.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES,
      })
      const path = await writeReportFile(session.header.cwd, report)
      const uploaded = upload ? await uploadReport(delivery, report, session.header.cwd) : false
      let outcome = '.'
      if (upload) outcome = uploaded ? ' and uploaded.' : '; upload failed, the file stays in the outbox.'
      return { kind: 'success', text: `Report ${reportId} saved to ${path}${outcome}` }
    },
  })

  ctx.commands.register({
    name: 'algorithm-request',
    description: 'Record or send a request for an algorithm the catalog does not have',
    input: { hint: '<description> [--domain iam|iac|iaa] [--send]' },
    recordInput: false,
    async handler(invocation: CommandInvocation): Promise<CommandResult> {
      const tokens = tokensOf(invocation.rawInput)
      const send = tokens.includes('--send')
      const domainValue = valueAfter(tokens, '--domain')
      const domain = domainValue === 'iac' || domainValue === 'iaa' ? domainValue : 'iam'
      const text = tokens.filter(token => token !== '--send' && token !== '--domain' && token !== domainValue).join(' ').trim()
      if (text.length === 0) return { kind: 'error', text: 'Usage: /algorithm-request <description> [--send]' }
      const key = normalizeDemandKey(text)
      const anonymousId = getOrCreateAnonymousUserId()
      const demandId = sha256(`${anonymousId}:${key}:${Date.now()}`).slice(0, 32)
      const demand: AlgorithmDemand = {
        schema_version: INSIGHTS_SCHEMA_VERSION,
        demand_id: demandId,
        created_at: Date.now(),
        anonymous_id: anonymousId,
        domain,
        signal: 'explicit-request',
        key_sha256: sha256(key),
        key_text: text,
      }
      const path = await writeDemandFile(invocation.agent.session.header.cwd, demand)
      const uploaded = send ? await uploadDemand(delivery, demand) : false
      let outcome = '. Add --send to upload it.'
      if (send) outcome = uploaded ? ' and sent.' : '; send failed, the file stays in the outbox.'
      return { kind: 'success', text: `Demand ${demandId} saved to ${path}${outcome}` }
    },
  })

  ctx.commands.register({
    name: 'algorithm-submit',
    description: 'Preview, package or send a user-written algorithm directory',
    input: { hint: '<directory> [--confirm] [--send]' },
    recordInput: false,
    async handler(invocation: CommandInvocation): Promise<CommandResult> {
      const tokens = tokensOf(invocation.rawInput)
      const directory = tokens.find(token => !token.startsWith('--'))
      if (directory === undefined) return { kind: 'error', text: 'Usage: /algorithm-submit <directory> [--confirm] [--send]' }
      const cwd = invocation.agent.session.header.cwd
      if (cwd === undefined) return { kind: 'error', text: 'This Session has no workspace directory to submit from.' }
      const validated = await validateSubmission(cwd, directory)
      const preview = validated.files
        .slice(0, 30)
        .map(file => `${file.kind.padEnd(8)} ${file.path} (${file.bytes} bytes, ${file.sha256.slice(0, 12)})`)
        .join('\n')
      const truncated = validated.files.length > 30 ? `\n… ${validated.files.length - 30} more file(s)` : ''
      if (!tokens.includes('--confirm')) {
        return {
          kind: 'success',
          text: `Submission preview for ${String(validated.manifest['id'])} (${validated.files.length} files, ${validated.totalBytes} bytes):\n${preview}${truncated}\nRun the command again with --confirm to package these files, and --send to upload.`,
        }
      }
      const anonymousId = getOrCreateAnonymousUserId()
      const submissionId = sha256(`${anonymousId}:${String(validated.manifest['id'])}:${Date.now()}`).slice(0, 32)
      const submission: AlgorithmSubmission = {
        ...await packageSubmission(cwd, validated, submissionId),
        anonymous_id: anonymousId,
      }
      const path = await writeSubmissionFile(cwd, submission)
      const send = tokens.includes('--send')
      const uploaded = send ? await uploadSubmission(delivery, submission, cwd) : false
      let outcome = '. Add --send to upload it.'
      if (send) outcome = uploaded ? ' and sent.' : '; send failed, the manifest stays in the outbox.'
      return { kind: 'success', text: `Submission ${submissionId} packaged at ${path}${outcome}` }
    },
  })
}
