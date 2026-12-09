/**
 * Versioned records shared by the algorithm insights reporter, server and
 * console. This package owns the wire vocabulary and the consent labels; it
 * registers no Cordis capability and has no lifecycle.
 * @module @deepseek-ai/dsh-insights-protocol
 */

/** Current wire and storage schema version for every insights record. */
export const INSIGHTS_SCHEMA_VERSION = 1

/** One IAX algorithm domain. */
export type AlgorithmDomain = 'iam' | 'iac' | 'iaa'

/** Algorithm tool names whose failures the reporter classifies. */
export const ALGORITHM_TOOL_NAMES = [
  'iaa_algorithm_run',
  'iac_algorithm_run',
  'iam_algorithm_run',
] as const

/** Algorithm search tool names; a zero-result search is a demand signal. */
export const ALGORITHM_SEARCH_TOOL_NAMES = [
  'iaa_algorithm_search',
  'iac_algorithm_search',
  'iam_algorithm_search',
] as const

/** Algorithm describe tool names; an unknown id is a demand signal. */
export const ALGORITHM_DESCRIBE_TOOL_NAMES = [
  'iaa_algorithm_describe',
  'iac_algorithm_describe',
  'iam_algorithm_describe',
] as const

/** How an algorithm call ended, for aggregation and reporting. */
export type AlgorithmOutcome = 'failure' | 'refusal' | 'gap' | 'input' | 'ok'

/** Machine-readable outcome reason. */
export type AlgorithmOutcomeReason =
  | 'bridge-error'
  | 'timeout'
  | 'invalid-result'
  | 'status-3'
  | 'unknown-id'
  | 'search-zero'
  | 'needs-input'
  | 'invalid-args'
  | 'ok'

/** Consent scope selected by the user for one report. */
export type ReportScope = 'minimal' | 'session' | 'local' | 'none'

/** Fixed labels the model must offer through `ask_user_question`. */
export const REPORT_SCOPE_LABELS: Readonly<Record<ReportScope, string>> = {
  minimal: 'Upload minimal report (metadata only)',
  session: 'Upload with this session excerpt',
  local: 'Save locally only',
  none: 'Do not report',
}

/** Keywords used to recognize a user's selected label in English or Chinese. */
export const REPORT_SCOPE_KEYWORDS: Readonly<Record<ReportScope, readonly string[]>> = {
  minimal: ['minimal', 'metadata', '最小'],
  session: ['session', 'excerpt', '会话'],
  local: ['local', '保存', '本地'],
  none: ['do not report', 'don\'t report', '不报告', '不发送'],
}

/** One classified algorithm event sent to the server. */
export interface AlgorithmOutcomeEvent {
  schema_version: typeof INSIGHTS_SCHEMA_VERSION
  event_id: string
  occurred_at: number
  anonymous_id: string
  session_id: string
  domain: AlgorithmDomain
  tool: string
  algorithm?: string
  operation?: string
  outcome: Exclude<AlgorithmOutcome, 'ok' | 'input'>
  reason: AlgorithmOutcomeReason
  error_name?: string
  error_code?: string
  error_message_sha256?: string
  catalog_version?: number
  algorithm_version?: number
  abi_version?: number
  query_sha256?: string
  query_text?: string
}

/** Metadata attached to one consented failure report. */
export interface ReportEnvironment {
  app: 'iax-harness'
  node: string
  platform: string
  arch: string
}

/** One file the user explicitly selected for a report. */
export interface ReportAttachment {
  name: string
  sha256: string
  bytes: number
}

/** The complete payload of a consented algorithm failure report. */
export interface AlgorithmReport {
  schema_version: typeof INSIGHTS_SCHEMA_VERSION
  report_id: string
  event_id: string
  created_at: number
  anonymous_id: string
  consent: { scope: Exclude<ReportScope, 'none'>; label: string; at: number }
  note?: string
  versions?: { catalog?: number; algorithm?: number; abi?: number }
  environment: ReportEnvironment
  algorithm: {
    domain: AlgorithmDomain
    tool: string
    id?: string
    operation?: string
  }
  failure: {
    name: string
    code: string
    message: string
  }
  arguments?: {
    sha256: string
    bytes: number
    excerpt?: string
  }
  session_excerpt?: unknown[]
  attachments: ReportAttachment[]
}

/** One explicit demand the user chose to send. */
export interface AlgorithmDemand {
  schema_version: typeof INSIGHTS_SCHEMA_VERSION
  demand_id: string
  created_at: number
  anonymous_id: string
  domain: AlgorithmDomain
  signal: 'explicit-request'
  key_sha256: string
  key_text: string
}

/** One file inside a submitted algorithm directory. */
export interface SubmissionFile {
  path: string
  sha256: string
  bytes: number
  kind: 'manifest' | 'source' | 'test' | 'sample' | 'license' | 'other'
}

/** One algorithm submission from a user. */
export interface AlgorithmSubmission {
  schema_version: typeof INSIGHTS_SCHEMA_VERSION
  submission_id: string
  created_at: number
  anonymous_id: string
  domain: AlgorithmDomain
  algorithm: { id: string; operation?: string; title: string; summary?: string }
  license: { file?: string; statement: string }
  consent: { statement: string; at: number; scope: 'source' }
  files: SubmissionFile[]
  manifest: unknown
}

/**
 * The domain a tool name belongs to.
 * @param tool - the algorithm tool name.
 * @returns the domain, or undefined for a non-algorithm tool.
 */
export function algorithmDomain(tool: string): AlgorithmDomain | undefined {
  if (tool.startsWith('iaa_')) return 'iaa'
  if (tool.startsWith('iac_')) return 'iac'
  if (tool.startsWith('iam_')) return 'iam'
  return undefined
}

/**
 * Whether a tool name runs one catalogued algorithm.
 * @param tool - the tool name.
 * @returns true for an algorithm run tool.
 */
export function isAlgorithmRunTool(tool: string): boolean {
  return (ALGORITHM_TOOL_NAMES as readonly string[]).includes(tool)
}

/**
 * Whether a tool name searches a catalog.
 * @param tool - the tool name.
 * @returns true for an algorithm search tool.
 */
export function isAlgorithmSearchTool(tool: string): boolean {
  return (ALGORITHM_SEARCH_TOOL_NAMES as readonly string[]).includes(tool)
}

/**
 * Whether a tool name describes one catalogued algorithm.
 * @param tool - the tool name.
 * @returns true for an algorithm describe tool.
 */
export function isAlgorithmDescribeTool(tool: string): boolean {
  return (ALGORITHM_DESCRIBE_TOOL_NAMES as readonly string[]).includes(tool)
}

/**
 * Normalize a query for exact-key demand aggregation: lowercase, trim, split on
 * whitespace, sort the words, and join with one space. Word order and case stop
 * an otherwise identical request from creating a second demand.
 * @param query - the model's search words or an unknown algorithm id.
 * @returns the stable key text used before hashing.
 */
export function normalizeDemandKey(query: string): string {
  return query.toLowerCase().trim().split(/\s+/u).filter(Boolean).sort().join(' ')
}

/**
 * Whether a selected option label names the requested consent scope.
 * @param label - the option label the user selected.
 * @param scope - the scope being checked.
 * @returns true when the label carries one of the scope's keywords.
 */
export function labelMatchesScope(label: string, scope: ReportScope): boolean {
  const normalized = label.toLowerCase()
  return REPORT_SCOPE_KEYWORDS[scope].some(keyword => normalized.includes(keyword))
}
