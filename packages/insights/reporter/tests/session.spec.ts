import { describe, expect, it } from 'vitest'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { findConsent, findLastFailure } from '../src/session.ts'

/** One tool call event. */
function call(callId: string, name: string, args: unknown, seq: number): SessionEvent {
  return {
    type: 'tool/call',
    seq,
    time: seq,
    data: { turn: 0, step: 0, callId, name, arguments: JSON.stringify(args) },
  } as unknown as SessionEvent
}

/** One tool result event. */
function result(
  callId: string,
  content: string,
  seq: number,
  error?: { name: string; code: string },
): SessionEvent {
  return {
    type: 'tool/result',
    seq,
    time: seq,
    data: {
      turn: 0,
      step: 0,
      message: {
        id: `m-${seq}`,
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: content }],
        isError: error !== undefined,
      },
      ...error === undefined ? {} : { error },
    },
  } as unknown as SessionEvent
}

/** One user question reply event. */
function reply(callId: string, labels: string[], seq: number): SessionEvent {
  return {
    type: 'user/message',
    seq,
    time: seq,
    data: {
      id: `u-${seq}`,
      role: 'user',
      source: { kind: 'user-question-reply', callId, outcome: 'answered' },
      content: [{
        type: 'text',
        text: JSON.stringify({
          kind: 'answer_to_pending_question',
          questions: [],
          answers: [{ id: 'report', selected: labels }],
        }),
      }],
    },
  } as unknown as SessionEvent
}

/** A Session-shaped view over a fixed event list. */
function session(events: SessionEvent[]): Session {
  return {
    id: 'session-1',
    header: { cwd: process.cwd() },
    readEvents: async () => events,
  } as unknown as Session
}

describe('session failure and consent scans', () => {
  const failureEvents = [
    call('c1', 'iac_algorithm_run', { id: 'geometry.polygon.boolean' }, 1),
    result('c1', 'The algorithm bridge failed (exit 1): boom', 2, { name: 'HarnessError', code: 'ALGORITHM_BRIDGE_FAILED' }),
  ]

  it('finds the last reportable failure', async () => {
    const found = await findLastFailure(session(failureEvents))
    expect(found?.classification).toMatchObject({
      outcome: 'failure',
      reason: 'bridge-error',
      algorithm: 'geometry.polygon.boolean',
    })
  })

  it('does not treat a missing input as reportable', async () => {
    const events = [
      call('c1', 'iac_algorithm_run', { id: 'geometry.x' }, 1),
      result('c1', JSON.stringify({ ok: false, needs_input: true }), 2),
    ]
    expect(await findLastFailure(session(events))).toBeUndefined()
  })

  it('requires a matching recorded user answer for consent', async () => {
    const events = [
      ...failureEvents,
      call('q1', 'ask_user_question', { questions: [] }, 3),
      result('q1', JSON.stringify({
        answers: [{ id: 'report', selected: ['Upload minimal report (metadata only)'] }],
      }), 4),
    ]
    const found = await findLastFailure(session(events))
    if (found === undefined) throw new Error('test fixture did not produce a failure')
    expect((await findConsent(session(events), found, 'minimal'))?.label)
      .toBe('Upload minimal report (metadata only)')
    expect(await findConsent(session(events), found, 'session')).toBeUndefined()
  })

  it('does not accept an answer recorded before the failure', async () => {
    const events = [
      call('q0', 'ask_user_question', { questions: [] }, 1),
      result('q0', JSON.stringify({ answers: [{ id: 'report', selected: ['Upload minimal report (metadata only)'] }] }), 2),
      call('c1', 'iac_algorithm_run', { id: 'geometry.x' }, 3),
      result('c1', 'boom', 4, { name: 'HarnessError', code: 'ALGORITHM_BRIDGE_FAILED' }),
    ]
    const found = await findLastFailure(session(events))
    if (found === undefined) throw new Error('test fixture did not produce a failure')
    expect(await findConsent(session(events), found, 'minimal')).toBeUndefined()
  })

  it('accepts a timed user-question reply steered as a user message', async () => {
    const events = [
      ...failureEvents,
      call('q1', 'ask_user_question', { questions: [] }, 3),
      reply('q1', ['Upload minimal report (metadata only)'], 4),
    ]
    const found = await findLastFailure(session(events))
    if (found === undefined) throw new Error('test fixture did not produce a failure')
    expect((await findConsent(session(events), found, 'minimal'))?.label)
      .toBe('Upload minimal report (metadata only)')
  })
})
