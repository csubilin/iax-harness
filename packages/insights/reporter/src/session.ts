/**
 * Session-log scans used by the report tool and the user commands. They read
 * the canonical `tool/call` and `tool/result` pair instead of maintaining a
 * second copy of the failure in a plugin-owned event.
 * @module @deepseek-ai/dsh-algorithm-insights/src/session
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
// Type-only: adds the user-question-reply variant to MessageSourceMap.
import type {} from '@deepseek-ai/dsh-user-questions'
import { labelMatchesScope, type ReportScope } from '@deepseek-ai/dsh-insights-protocol'
import {
  classifyFailure, classifyValue, parsedText, record, textOf,
  type AlgorithmClassification,
} from './classification.ts'

/** One reportable algorithm failure found in a Session log. */
export interface SessionFailure {
  callId: string
  tool: string
  args: Record<string, unknown>
  classification: AlgorithmClassification
  callEvent: SessionEvent
  resultEvent: SessionEvent
  callIndex: number
  resultIndex: number
}

/** One recorded user answer that authorizes a report scope. */
export interface ConsentRecord {
  label: string
  at: number
  resultIndex: number
}

/** Parse one `tool/call` argument string. */
function callArguments(data: { arguments: string }): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(data.arguments) as unknown)
  } catch {
    return undefined
  }
}

/** Classify one `tool/result` event from the log's own fields. */
function classifyEvent(
  tool: string,
  args: unknown,
  event: Extract<SessionEvent, { type: 'tool/result' }>,
): AlgorithmClassification | undefined {
  if (event.data.message.isError === true) {
    return classifyFailure(tool, args, {
      ...event.data.error === undefined ? {} : { name: event.data.error.name, code: event.data.error.code },
      message: textOf(event.data.message.content),
    })
  }
  return classifyValue(tool, args, parsedText(event.data.message.content))
}

/**
 * Find the last failure or data refusal in a Session.
 *
 * A gap (unknown id or zero-result search) and an input mistake are
 * deliberately excluded: the report tool exists for failures the platform can
 * investigate, not for a demand signal or the model's own bad arguments.
 * @param session - Session whose canonical log is scanned.
 * @returns the last reportable failure, or undefined.
 */
export async function findLastFailure(session: Session): Promise<SessionFailure | undefined> {
  const events = await session.readEvents()
  const calls = new Map<string, { name: string; args: Record<string, unknown>; index: number; event: SessionEvent }>()
  let found: SessionFailure | undefined

  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    if (event === undefined) continue
    if (event.type === 'tool/call') {
      const args = callArguments(event.data)
      if (args !== undefined) {
        calls.set(String(event.data.callId), { name: event.data.name, args, index, event })
      }
      continue
    }
    if (event.type !== 'tool/result') continue
    const call = calls.get(String(event.data.message.toolCallId))
    if (call === undefined) continue
    const classification = classifyEvent(call.name, call.args, event)
    if (classification === undefined) continue
    if (classification.outcome !== 'failure' && classification.outcome !== 'refusal') continue
    found = {
      callId: String(event.data.message.toolCallId),
      tool: call.name,
      args: call.args,
      classification,
      callEvent: call.event,
      resultEvent: event,
      callIndex: call.index,
      resultIndex: index,
    }
  }

  return found
}

/** Labels selected by one `ask_user_question` result. */
function selectedLabels(content: readonly ContentBlock[]): string[] {
  const value = record(parsedText(content))
  const answers = value?.['answers']
  if (!Array.isArray(answers)) return []
  return answers.flatMap((answer) => {
    const selected = record(answer)?.['selected']
    if (!Array.isArray(selected)) return []
    return selected.filter((label): label is string => typeof label === 'string')
  })
}

/**
 * Find the last user-question answer after a failure whose selected label names
 * the requested scope. The report tool refuses uploads without this record.
 * @param session - Session whose canonical log is scanned.
 * @param failure - the failure being reported.
 * @param scope - the scope the model claims the user chose.
 * @returns the matching consent record, or undefined.
 */
export async function findConsent(
  session: Session,
  failure: SessionFailure,
  scope: ReportScope,
): Promise<ConsentRecord | undefined> {
  const events = await session.readEvents()
  const calls = new Map<string, string>()
  const askIds = new Set<string>()
  let consent: ConsentRecord | undefined

  for (let index = failure.resultIndex + 1; index < events.length; index++) {
    const event = events[index]
    if (event === undefined) continue
    if (event.type === 'tool/call') {
      calls.set(String(event.data.callId), event.data.name)
      if (event.data.name === 'ask_user_question') askIds.add(String(event.data.callId))
      continue
    }
    if (event.type === 'user/message') {
      const source = event.data.source
      if (source.kind !== 'user-question-reply' || !askIds.has(String(source.callId))) continue
      const label = selectedLabels(event.data.content).find(candidate => labelMatchesScope(candidate, scope))
      if (label !== undefined) consent = { label, at: event.time, resultIndex: index }
      continue
    }
    if (event.type !== 'tool/result') continue
    const callId = String(event.data.message.toolCallId)
    if (calls.get(callId) !== 'ask_user_question') continue
    const label = selectedLabels(event.data.message.content).find(candidate => labelMatchesScope(candidate, scope))
    if (label !== undefined) {
      consent = { label, at: event.time, resultIndex: index }
    }
  }

  return consent
}
