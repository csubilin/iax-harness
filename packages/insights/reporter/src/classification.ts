/**
 * Outcome classification for algorithm tool calls. Pure functions only: the
 * reporter and its tests read the same rules, and no signal depends on parsing
 * rendered prose.
 * @module @deepseek-ai/dsh-algorithm-insights/src/classification
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import {
  algorithmDomain,
  isAlgorithmDescribeTool,
  isAlgorithmRunTool,
  isAlgorithmSearchTool,
  normalizeDemandKey,
  type AlgorithmDomain,
  type AlgorithmOutcomeReason,
} from '@deepseek-ai/dsh-insights-protocol'

/** One classified algorithm call. */
export interface AlgorithmClassification {
  outcome: 'failure' | 'refusal' | 'gap' | 'input'
  reason: AlgorithmOutcomeReason
  domain: AlgorithmDomain
  algorithm?: string
  operation?: string
  errorName?: string
  errorCode?: string
  message?: string
  queryText?: string
}

/** A classification that can be reported or aggregated. */
export type ReportableClassification = AlgorithmClassification & { outcome: 'failure' | 'refusal' | 'gap' }

/**
 * Whether a classification represents a reportable failure, refusal or gap.
 * @param classification - the classification to inspect.
 * @returns true unless the outcome is an input mistake.
 */
export function isReportable(
  classification: AlgorithmClassification,
): classification is ReportableClassification {
  return classification.outcome !== 'input'
}

/**
 * Narrow an unknown JSON value to a plain record.
 * @param value - the candidate value.
 * @returns the value as a plain record, or undefined.
 */
export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Concatenate the text blocks of one tool result.
 * @param content - the result's content blocks.
 * @returns the joined text.
 */
export function textOf(content: readonly ContentBlock[]): string {
  return content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

/**
 * Parse a JSON tool result.
 * @param content - the result's content blocks.
 * @returns the parsed value, or undefined when the text is not JSON.
 */
export function parsedText(content: readonly ContentBlock[]): unknown {
  const text = textOf(content).trim()
  if (text.length === 0) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** The algorithm id carried by the call arguments, when present. */
function algorithmOf(args: unknown): string | undefined {
  const value = record(args)?.['id']
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** The operation carried by the call arguments or the result, when present. */
function operationOf(args: unknown, value: unknown): string | undefined {
  const fromArgs = record(args)?.['operation']
  if (typeof fromArgs === 'string' && fromArgs.length > 0) return fromArgs
  const fromValue = record(value)?.['operation']
  return typeof fromValue === 'string' && fromValue.length > 0 ? fromValue : undefined
}

/**
 * Classify a non-error result value.
 * @param tool - the tool name that ran.
 * @param args - the call arguments.
 * @param value - the canonical result value.
 * @returns the classification, or undefined for a successful or unrelated call.
 */
export function classifyValue(tool: string, args: unknown, value: unknown): AlgorithmClassification | undefined {
  const domain = algorithmDomain(tool)
  if (domain === undefined) return undefined
  const algorithm = algorithmOf(args)
  const operation = operationOf(args, value)
  const document = record(value)

  if (isAlgorithmSearchTool(tool)) {
    if (document?.['total'] === 0) {
      const query = record(args)?.['query']
      return {
        outcome: 'gap',
        reason: 'search-zero',
        domain,
        ...operation === undefined ? {} : { operation },
        ...typeof query === 'string' && query.trim().length > 0
          ? { queryText: normalizeDemandKey(query) }
          : {},
      }
    }
    return undefined
  }

  if (isAlgorithmDescribeTool(tool) || isAlgorithmRunTool(tool)) {
    if (document?.['needs_input'] === true) {
      return { outcome: 'input', reason: 'needs-input', domain, ...algorithm === undefined ? {} : { algorithm } }
    }
    const refused = document?.['refused']
    if (document?.['ok'] === false) {
      if (typeof refused === 'string' && refused.includes('Unknown algorithm id')) {
        return {
          outcome: 'gap',
          reason: 'unknown-id',
          domain,
          ...algorithm === undefined ? {} : { algorithm },
          ...operation === undefined ? {} : { operation },
        }
      }
      return {
        outcome: 'refusal',
        reason: 'status-3',
        domain,
        ...algorithm === undefined ? {} : { algorithm },
        ...operation === undefined ? {} : { operation },
        message: typeof refused === 'string' ? refused : 'the algorithm refused the data',
      }
    }
    if (document?.['status'] === 3) {
      return {
        outcome: 'refusal',
        reason: 'status-3',
        domain,
        ...algorithm === undefined ? {} : { algorithm },
        ...operation === undefined ? {} : { operation },
        message: typeof refused === 'string' ? refused : 'the algorithm refused the data',
      }
    }
  }

  return undefined
}

/**
 * Classify a thrown execution failure.
 * @param tool - the tool name that ran.
 * @param args - the call arguments.
 * @param error - failure identity and message.
 * @returns the classification, or undefined for an unrelated tool.
 */
export function classifyFailure(
  tool: string,
  args: unknown,
  error: { name?: string; code?: string; message: string },
): AlgorithmClassification | undefined {
  const domain = algorithmDomain(tool)
  if (domain === undefined) return undefined
  const code = error.code ?? 'TOOL_ERROR'
  if (code === 'INVALID_ARGS') return { outcome: 'input', reason: 'invalid-args', domain }
  const algorithm = algorithmOf(args)
  return {
    outcome: 'failure',
    reason: code === 'ALGORITHM_BRIDGE_TIMEOUT' ? 'timeout' : 'bridge-error',
    domain,
    ...algorithm === undefined ? {} : { algorithm },
    errorName: error.name ?? 'Error',
    errorCode: code,
    message: error.message,
  }
}

/**
 * Classify one finished algorithm tool call.
 * @param tool - the tool name that ran.
 * @param args - the call arguments.
 * @param result - the executed tool result, including the canonical value.
 * @returns the classification, or undefined for a successful or unrelated call.
 */
export function classifyToolResult(
  tool: string,
  args: unknown,
  result: ToolExecutionResult,
): AlgorithmClassification | undefined {
  return result.isError
    ? classifyFailure(tool, args, {
      ...result.error.info === undefined ? {} : { name: result.error.info.name, code: result.error.info.code },
      message: result.error.message,
    })
    : classifyValue(tool, args, result.value)
}
