import { describe, expect, it } from 'vitest'
import { REPORT_SCOPE_LABELS } from '@deepseek-ai/dsh-insights-protocol'
import type { PendingUserQuestion } from '@deepseek-ai/dsh-user-questions/types'
import { pendingReportQuestion, REPORT_LABELS } from '../src/client/AlgorithmReportAction.tsx'

/** One answerable question with the given option labels. */
function ask(callId: string, labels: readonly string[]): PendingUserQuestion {
  return {
    callId: callId as PendingUserQuestion['callId'],
    state: 'open',
    questions: [{ id: 'scope', question: 'Report this?', options: labels.map(label => ({ label })) }],
  }
}

describe('pendingReportQuestion', () => {
  it('matches the protocol scope labels', () => {
    expect([...REPORT_LABELS].sort()).toEqual([...Object.values(REPORT_SCOPE_LABELS)].sort())
  })

  it('returns nothing when no question offers a report scope', () => {
    expect(pendingReportQuestion([])).toBeUndefined()
    expect(pendingReportQuestion([ask('call-1', ['Yes', 'No'])])).toBeUndefined()
  })

  it('returns the newest open report question and skips later unrelated ones', () => {
    const older = ask('call-1', ['Upload minimal report (metadata only)', 'Do not report'])
    expect(pendingReportQuestion([older])).toBe(older)
    expect(pendingReportQuestion([older, ask('call-2', ['Approve', 'Decline'])])).toBe(older)
    expect(pendingReportQuestion([older, ask('call-3', ['Save locally only'])])?.callId).toBe('call-3')
  })
})
