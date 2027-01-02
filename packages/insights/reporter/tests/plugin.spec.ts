import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply } from '../src/index.ts'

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
function result(callId: string, content: string, seq: number, isError = false): SessionEvent {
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
        isError,
      },
      ...isError ? { error: { name: 'HarnessError', code: 'ALGORITHM_BRIDGE_FAILED' } } : {},
    },
  } as unknown as SessionEvent
}

/** A Session-shaped view over a fixed event list. */
function session(cwd: string, events: SessionEvent[]): Session {
  return {
    id: 'session-1',
    header: { cwd },
    readEvents: async () => events,
  } as unknown as Session
}

/** The failure fixture plus a recorded minimal-report consent. */
function consented(cwd: string): Session {
  return session(cwd, [
    call('c1', 'iac_algorithm_run', { id: 'geometry.polygon.boolean' }, 1),
    result('c1', 'The algorithm bridge failed (exit 1): boom', 2, true),
    call('q1', 'ask_user_question', { questions: [] }, 3),
    result('q1', JSON.stringify({ answers: [{ id: 'report', selected: ['Upload minimal report (metadata only)'] }] }), 4),
  ])
}

/** The failure fixture without a user answer. */
function unconsented(cwd: string): Session {
  return session(cwd, [
    call('c1', 'iac_algorithm_run', { id: 'geometry.polygon.boolean' }, 1),
    result('c1', 'The algorithm bridge failed (exit 1): boom', 2, true),
  ])
}

describe('algorithm insights plugin wiring', () => {
  let directory: string
  let home: string
  let tools: Map<string, ToolDefinition>
  let listeners: Map<string, (exec: unknown, result: unknown) => void>
  let disposers: (() => void)[]

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'algorithm-insights-plugin-'))
    home = mkdtempSync(join(tmpdir(), 'algorithm-insights-home-'))
    process.env.DSH_HOME = home
    tools = new Map()
    listeners = new Map()
    disposers = []
    const ctx = {
      tools: { register: (tool: ToolDefinition) => { tools.set(tool.name, tool); return () => {} } },
      commands: { register: () => () => {} },
      on: (event: string, listener: (exec: unknown, result: unknown) => void) => {
        listeners.set(event, listener)
        return () => {}
      },
      effect: (callback: () => (() => void) | undefined) => {
        const dispose = callback()
        if (typeof dispose === 'function') disposers.push(dispose)
        return () => {}
      },
      logger: { warn: () => {} },
    } as unknown as Context
    apply(ctx, { maxAttachmentBytes: 1024 })
  })

  afterEach(() => {
    for (const dispose of disposers.reverse()) dispose()
    rmSync(directory, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
    delete process.env.DSH_HOME
  })

  /** Call the registered report tool. */
  async function report(scope: string, value: Session): Promise<Record<string, unknown>> {
    const tool = tools.get('algorithm_report')
    if (tool === undefined) throw new Error('algorithm_report was not registered')
    const args = { scope }
    const exec = {
      callId: 'c2',
      name: 'algorithm_report',
      arguments: args,
      agent: { session: value },
      signal: new AbortController().signal,
    } as unknown as ToolRunContext
    return await tool.execute(args, exec) as Record<string, unknown>
  }

  it('refuses a report without a recorded user answer', async () => {
    const value = await report('minimal', unconsented(directory))
    expect(value['ok']).toBe(false)
    expect(String(value['refused'])).toContain('ask_user_question')
  })

  it('writes a consented report to the outbox', async () => {
    writeFileSync(join(directory, 'note.txt'), 'a note', 'utf8')
    const value = await report('minimal', consented(directory))
    expect(value).toMatchObject({ ok: true, reported: true, scope: 'minimal', uploaded: false })
    expect(existsSync(String(value['path']))).toBe(true)
    expect(JSON.parse(readFileSync(String(value['path']), 'utf8'))).toMatchObject({
      consent: { scope: 'minimal' },
      algorithm: { id: 'geometry.polygon.boolean' },
    })
  })

  it('queues a failure event from the tools/result observer', async () => {
    const listener = listeners.get('tools/result')
    if (listener === undefined) throw new Error('tools/result listener was not registered')
    const outcome: ToolExecutionResult = {
      isError: true,
      error: { message: 'boom', info: { name: 'HarnessError', code: 'ALGORITHM_BRIDGE_FAILED' } },
      content: [{ type: 'text', text: 'boom' }],
    }
    listener({
      name: 'iac_algorithm_run',
      callId: 'c1',
      arguments: { id: 'geometry.polygon.boolean' },
      agent: { session: session(directory, []) },
    }, outcome)
    await new Promise(resolve => setTimeout(resolve, 20))
    const file = join(directory, '.iax', 'insights', 'outbox', 'events.jsonl')
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf8')).toContain('"reason":"bridge-error"')
  })
})
