import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { buildReport } from '../src/report.ts'
import { findLastFailure } from '../src/session.ts'
import { uploadReport, writeReportFile } from '../src/outbox.ts'

/** One tool call event. */
function call(args: unknown, seq: number): SessionEvent {
  return {
    type: 'tool/call',
    seq,
    time: seq,
    data: { turn: 0, step: 0, callId: 'c1', name: 'iac_algorithm_run', arguments: JSON.stringify(args) },
  } as unknown as SessionEvent
}

/** One failed tool result event. */
function failure(message: string, seq: number): SessionEvent {
  return {
    type: 'tool/result',
    seq,
    time: seq,
    data: {
      turn: 0,
      step: 0,
      message: {
        id: 'm1',
        role: 'tool',
        source: { kind: 'tool', callId: 'c1' },
        toolCallId: 'c1',
        content: [{ type: 'text', text: message }],
        isError: true,
      },
      error: { name: 'HarnessError', code: 'ALGORITHM_BRIDGE_FAILED' },
    },
  } as unknown as SessionEvent
}

/** One successful tool result event. */
function success(callId: string, content: string, seq: number): SessionEvent {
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
        isError: false,
      },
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

describe('report building', () => {
  let directory: string
  let home: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'algorithm-report-work-'))
    home = mkdtempSync(join(tmpdir(), 'algorithm-report-home-'))
    process.env.DSH_HOME = home
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
    delete process.env.DSH_HOME
  })

  /** The one failure fixture every test starts from. */
  async function fixture(): Promise<{ session: Session; failure: NonNullable<Awaited<ReturnType<typeof findLastFailure>>> }> {
    const events = [
      success('c0', JSON.stringify({ catalog_version: 7, algorithm_version: 3, abi_version: 1 }), 0),
      call({ id: 'geometry.polygon.boolean', source: join(directory, 'mine.iam') }, 1),
      failure(`bridge failed while reading ${join(directory, 'mine.iam')}`, 2),
    ]
    const value = session(directory, events)
    const found = await findLastFailure(value)
    if (found === undefined) throw new Error('fixture did not produce a failure')
    return { session: value, failure: found }
  }

  it('keeps a minimal report to metadata and redacts the workspace root', async () => {
    const { session: value, failure: found } = await fixture()
    const { report } = await buildReport({
      session: value,
      failure: found,
      scope: 'minimal',
      label: 'Upload minimal report (metadata only)',
      attach: '',
      maxAttachmentBytes: 1024,
    })
    expect(report.algorithm.id).toBe('geometry.polygon.boolean')
    expect(report.versions).toEqual({ catalog: 7, algorithm: 3, abi: 1 })
    expect(report.failure.message).toContain('<workspace>')
    expect(report.failure.message).not.toContain(directory)
    expect(report.arguments?.excerpt).toBeUndefined()
    expect(report.session_excerpt).toBeUndefined()
  })

  it('adds the argument excerpt and the tool pair only in the session scope', async () => {
    const { session: value, failure: found } = await fixture()
    const { report } = await buildReport({
      session: value,
      failure: found,
      scope: 'session',
      label: 'Upload with this session excerpt',
      attach: '',
      maxAttachmentBytes: 1024,
    })
    expect(report.arguments?.excerpt).toContain('geometry.polygon.boolean')
    expect(report.session_excerpt).toHaveLength(2)
    expect(JSON.stringify(report.session_excerpt)).toContain('<workspace>')
  })

  it('copies only the files the user selected into the outbox', async () => {
    const { session: value, failure: found } = await fixture()
    writeFileSync(join(directory, 'note.txt'), 'a note', 'utf8')
    const { report } = await buildReport({
      session: value,
      failure: found,
      scope: 'minimal',
      label: 'Upload minimal report (metadata only)',
      attach: 'note.txt',
      maxAttachmentBytes: 1024,
    })
    expect(report.attachments).toHaveLength(1)
    expect(report.attachments[0]?.name).toBe('note.txt')
    expect(existsSync(join(directory, '.iax', 'insights', 'outbox', 'attachments', report.report_id, 'note.txt'))).toBe(true)
  })

  it('refuses an attachment that escapes the workspace', async () => {
    const { session: value, failure: found } = await fixture()
    await expect(buildReport({
      session: value,
      failure: found,
      scope: 'minimal',
      label: 'Upload minimal report (metadata only)',
      attach: '../outside.txt',
      maxAttachmentBytes: 1024,
    })).rejects.toThrow('escapes the workspace')
  })

  it('writes the report where the operator expects it', async () => {
    const { session: value, failure: found } = await fixture()
    const { report, reportId } = await buildReport({
      session: value,
      failure: found,
      scope: 'minimal',
      label: 'Upload minimal report (metadata only)',
      attach: '',
      maxAttachmentBytes: 1024,
    })
    const path = await writeReportFile(directory, report)
    expect(path).toContain(join('.iax', 'insights', 'outbox', 'reports', `${reportId}.json`))
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ report_id: reportId })
  })

  it('uploads the report JSON and then each selected file', async () => {
    const { session: value, failure: found } = await fixture()
    writeFileSync(join(directory, 'note.txt'), 'a note', 'utf8')
    const { report } = await buildReport({
      session: value,
      failure: found,
      scope: 'minimal',
      label: 'Upload minimal report (metadata only)',
      attach: 'note.txt',
      maxAttachmentBytes: 1024,
    })
    const calls: Array<{ url: string; init: RequestInit }> = []
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url: input, init: init ?? {} })
      return new Response(null, { status: 200 })
    })
    const uploaded = await uploadReport({
      endpoint: 'https://example.test/insights/v1',
      enabled: true,
      ingestToken: 'token',
    }, report, directory)
    expect(uploaded).toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.url).toBe('https://example.test/insights/v1/reports')
    expect(calls[1]?.url).toContain('/reports/files?')
    expect(calls[1]?.url).toContain(`sha256=${report.attachments[0]?.sha256 ?? ''}`)
    expect(Buffer.from(calls[1]?.init.body as ArrayBuffer).toString('utf8')).toBe('a note')
  })
})
