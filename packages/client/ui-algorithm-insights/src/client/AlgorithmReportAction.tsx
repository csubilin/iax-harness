/**
 * Tool-card action for a failed algorithm run: reopen the pending report
 * question. It never uploads; the answer reaches the reporter through the
 * canonical ask_user_question record.
 * @module @deepseek-ai/dsh-client-ui-algorithm-insights/client
 */

import type { ReactNode } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
// Type-only: the tool-slot merge and the Context `userQuestionPanels` service.
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
// Type-only: the session standard `useProjection` seat and pending-interaction map.
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
// Type-only: the `userQuestions` projection key and the `question` pending interaction.
import type {} from '@deepseek-ai/dsh-client-ui-user-questions/client'
import type { AskUserQuestionItem, PendingUserQuestion } from '@deepseek-ai/dsh-user-questions/types'

/** The run tools whose failures the reporter can report. */
const RUN_TOOLS: ReadonlySet<string> = new Set(['iaa_algorithm_run', 'iac_algorithm_run', 'iam_algorithm_run'])

/**
 * Option labels the reporter's question offers; no other question gets the
 * shortcut. `shortcut:` duplicated from the protocol's REPORT_SCOPE_LABELS
 * because a Client bundle may not value-import a Host package; the test keeps
 * the two lists equal.
 */
export const REPORT_LABELS: ReadonlySet<string> = new Set([
  'Upload minimal report (metadata only)',
  'Upload with this session excerpt',
  'Save locally only',
  'Do not report',
])

/**
 * The newest still-answerable question that offers the reporter's scopes.
 * @param active - the projection's answerable questions, in ask order.
 * @returns the report question, or undefined when none is open.
 */
export function pendingReportQuestion(active: readonly PendingUserQuestion[]): PendingUserQuestion | undefined {
  return [...active].reverse().find(item => offersReportScope(item.questions))
}

/** Whether one question batch offers the reporter's scopes. */
function offersReportScope(questions: readonly AskUserQuestionItem[]): boolean {
  return questions.some(question => question.options?.some(option => REPORT_LABELS.has(option.label)) === true)
}

/** Services the action reads. */
export interface AlgorithmReportActionFace {
  hooks: {
    /** Highest-precedence pending interaction per Session, including an open blocking question. */
    pending: HostObservable<ReadonlyMap<SessionId, SessionPendingInteraction>>
  }
  /**
   * Reopen one call's question panel.
   * @param sessionId - Session owning the call.
   * @param callId - `ask_user_question` call to reopen.
   * @returns whether the call was still answerable.
   */
  reveal: (sessionId: SessionId, callId: string) => boolean
}

/** Props of one tool-call action entry. */
type Props = PropsRuntime<'tool.call.actions'> & PropsLocale<'algorithmInsights'> & InjectFace<AlgorithmReportActionFace>

/**
 * Show "Report this problem" under a failed algorithm run while its report
 * question is still answerable.
 * @param props - tool owner data, the Session projection seat, and the reveal face.
 * @returns the action row, or nothing when this call has no open report question.
 */
export function AlgorithmReportAction({ toolName, phase, sessionId, useProjection, usePending, reveal, t }: Props): ReactNode {
  const questions = useProjection('userQuestions')
  const interactions = usePending(value => value)
  if (phase !== 'result' || !RUN_TOOLS.has(toolName)) return null
  const interaction = interactions.get(sessionId)
  const callId = pendingReportQuestion(questions?.active ?? [])?.callId
    ?? (interaction?.kind === 'question' && interaction.callId !== undefined && offersReportScope(interaction.questions)
      ? interaction.callId
      : undefined)
  if (callId === undefined) return null
  return (
    <div style={{ marginTop: 4 }}>
      <button type="button" onClick={() => { reveal(sessionId, String(callId)) }}>
        {t('reportAction')}
      </button>
    </div>
  )
}
