/** Keyless IAX task accounting through the real Web Host. Synthetic evidence and native jobs stay in the temporary workspace. */
import { execFile } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { estimateContent, estimateMessage, estimateToolsTokens, ROLE_OVERHEAD } from '@deepseek-ai/dsh-token-meter/estimate'
import { launchWebScaffold, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { REPO_ROOT } from './support.ts'

const PROVIDER = 'iax-usage-fixture'
const REQUEST = 'iax-view-learning'
const PRIVATE = 'SYNTHETIC_LOCAL_IAX'
const DOCUMENT = `${PRIVATE}.iaxp`
const ROUTE = '/iam-drawingview'
const GEOMETRY_OPERATIONS = ['contour-reconstruction', 'mesh-check'] as const
const MEASURE = process.env.DSH_IAX_USAGE_PERF === '1' && webSnapshotMode() === 'replay'
const NATIVE = MEASURE && process.env.DSH_IAX_NATIVE_GEOMETRY === '1'

interface Exchange {
  options: GenerateOptions
  outputTokens: number
}

function isLearningSource(kind: string | undefined): boolean {
  return kind === REQUEST
}

class TaskAdapter extends LlmAdapter {
  readonly exchanges: Exchange[] = []

  override async listModels(provider: string) { return [{ provider, id: 'scripted', name: 'Scripted' }] }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const task = options.messages.findLast(message => message.role === 'user')
    const content = task?.content[0]
    if (content?.type !== 'text') throw new Error('The measured request has no text task.')
    if (options.messages.some(message => message.role === 'tool')) {
      const block = { type: 'text' as const, text: 'Completed. See the result in the workspace.' }
      this.exchanges.push({ options, outputTokens: estimateContent([block]) })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: block.text }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    let name: string
    let args: string
    if (isLearningSource(task?.source?.kind)) {
      const capture = JSON.parse(content.text.split('\n\n').at(-1)!) as { id: string; observations: { facts: { id: number }[] } }
      const evidence = capture.observations.facts.slice(0, 2).map(fact => fact.id)
      name = 'iax_view_save_business_reference'
      args = JSON.stringify({ capture_id: capture.id, title: 'Review entities',
        intent: { text: 'Prepare drawing entities for review.', evidence },
        steps: [{ text: 'Select and categorize entities.', evidence }], rules: [], unknowns: [] })
    } else {
      const operation = GEOMETRY_OPERATIONS.find(candidate => content.text === `Run ${candidate} locally.`)
      if (operation === undefined) throw new Error('Unexpected synthetic task.')
      name = 'iax_geometry_run'
      args = JSON.stringify({ operation })
    }
    const id = brandString<ToolCallId>('iax-usage-call')
    const block = { type: 'tool-call' as const, id, name, arguments: args }
    this.exchanges.push({ options, outputTokens: estimateContent([block]) })
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

function total(exchanges: Exchange[], fullEvidence?: string): number {
  return exchanges.reduce((sum, { options, outputTokens }) => {
    const input = options.messages.reduce((tokens, message) => {
      if (message.id === undefined) return tokens + ROLE_OVERHEAD + estimateContent(message.content)
      if (fullEvidence !== undefined && message.role === 'user' && isLearningSource(message.source.kind)) {
        const block = message.content[0]
        if (block?.type !== 'text') throw new Error('The learning prompt is missing.')
        const instructions = block.text.slice(0, block.text.lastIndexOf('\n\n') + 2)
        return tokens + estimateMessage({ ...message, content: [{ type: 'text', text: instructions + fullEvidence }] })
      }
      return tokens + estimateMessage(message)
    }, 0)
    const tools = options.tools === undefined ? 0
      : estimateToolsTokens({ config: { provider: options.provider, model: options.model }, tools: options.tools })
    return sum + input + tools + outputTokens
  }, 0)
}

function p95(samples: number[]): number {
  return samples.toSorted((a, b) => a - b)[Math.ceil(0.95 * samples.length) - 1]!
}

/** Drop per-run file paths and timings so two job reports can be compared. */
function normalizeReport(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeReport)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !['path', 'report_path', 'seconds', 'milliseconds'].includes(key))
    .map(([key, entry]) => [key, normalizeReport(entry)]))
}

function viewEvents(count: number, refs: number) {
  return Array.from({ length: count }, (_, index) => {
    const sequence = index + 1
    const base = { schema: 'iax.iam.view-event/1', eventId: `event-${sequence}`, sequence,
      view: { id: 'drawing.browse', domain: 'drawing', mode: 'browse' }, document: { name: DOCUMENT, hasRevision: false } }
    if (sequence % 2 === 0) return { ...base, kind: 'edit.committed',
      edit: { operation: 'set-layer', before: `${PRIVATE}_draft_${sequence}`, after: `${PRIVATE}_review_${sequence}` } }
    return { ...base, kind: 'selection.changed', selection: { version: sequence, count: refs,
      refs: Array.from({ length: refs }, (_, item) => ({ kind: 'handle', value: `${PRIVATE}_${sequence}_${item}` })) } }
  })
}

let scaffold: WebScaffold
const adapter = new TaskAdapter()

beforeAll(async () => {
  if (!MEASURE) return
  scaffold = await launchWebScaffold({ profile: { hmr: false, packages: [
    { dir: join(REPO_ROOT, 'packages/iax/views'), enabled: true },
    { dir: join(REPO_ROOT, 'packages/bundle/iax'), enabled: true },
    { dir: join(REPO_ROOT, 'packages/iax/iam/algorithm-bridge'), enabled: true },
  ] }, extraOverlayPath: join(REPO_ROOT, 'packages/bundle/iax/model-protection.patch.yml') })
  scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], adapter))
})

afterAll(async () => { await scaffold?.close() })

async function openCase(id: string) {
  const cwd = join(scaffold.workspaceCwd, id)
  await mkdir(cwd)
  const workspace = await scaffold.ctx.workspaceRegistry.create(cwd)
  const handle = await scaffold.ctx.agents.create({ sessionId: brandString<SessionId>(id), meta: { cwd },
    agentOptions: { provider: PROVIDER, model: 'scripted' },
    setup: agentCtx => scaffold.ctx.agentPresets.mount(agentCtx).then(() => undefined) })
  try {
    await workspace.attachSession(handle.agent.id)
    return { cwd, agent: handle.agent, [Symbol.asyncDispose]: () => handle.dispose() }
  } catch (error) {
    await handle.dispose()
    throw error
  }
}

async function post(action: string, body: object, token?: string) {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (token !== undefined) headers.set('x-iam-capability', token)
  const response = await scaffold.hostFetch(ROUTE + action, { method: 'POST', headers, body: JSON.stringify(body) })
  const result: unknown = await response.json()
  expect(response.ok, JSON.stringify(result)).toBe(true)
  return result
}

function toolResult(exchanges: Exchange[]): string {
  expect(exchanges).toHaveLength(2)
  expect(JSON.stringify(exchanges.map(exchange => exchange.options))).not.toContain(PRIVATE)
  const content = exchanges[1]!.options.messages.findLast(message => message.role === 'tool')?.content[0]
  if (content?.type !== 'text') throw new Error('The second request did not contain the tool result.')
  return content.text
}

it.skipIf(!MEASURE)('estimates the full learning turn for twenty synthetic demonstrations', async () => {
  const samples = []
  for (let index = 0; index < 20; index += 1) {
    const actions = 2 + 2 * index + (index >= 15 ? 20 : 0)
    const refs = 1 + index % 5
    await using run = await openCase(`learning-${index}`)
    await writeFile(join(run.cwd, DOCUMENT), 'synthetic drawing')
    const address = `dsh-resource://file/session/${run.agent.id}/${DOCUMENT}`
    const capability = await post('/session/capability', { address }) as { token: string }
    expect(await post('/events', { events: viewEvents(actions, refs) }, capability.token)).toMatchObject({ accepted: actions, rejected: 0 })
    const start = adapter.exchanges.length
    const settled = scaffold.whenTurnSettled()
    await post('/agent/analyze', { request: 'learn' }, capability.token)
    expect(await settled).toBe(run.agent.id)
    const exchanges = adapter.exchanges.slice(start)
    const result = JSON.parse(toolResult(exchanges)) as { id: string; status: string }
    expect(result.status).toBe('draft')
    const saved = JSON.parse(await readFile(join(run.cwd, '.iax', 'view-business-references', `${result.id}.json`), 'utf8')) as
      Record<'id' | 'capturedAt' | 'domain' | 'document' | 'observations' | 'reportedDrops' | 'rejected', unknown>
    const { id, capturedAt, domain, document, observations, reportedDrops, rejected } = saved
    // Same model exchanges, with the full local evidence record substituted in both requests.
    const fullEvidence = JSON.stringify({ id, capturedAt, domain, document, observations, reportedDrops, rejected })
    expect(fullEvidence).toContain(PRIVATE)
    samples.push({ actions, refs, requests: exchanges.length,
      protected: total(exchanges), fullEvidenceControl: total(exchanges, fullEvidence) })
  }
  console.info(JSON.stringify({ workflow: 'learning', unit: 'estimated-tokens', samples,
    p95: { protected: p95(samples.map(sample => sample.protected)),
      fullEvidenceControl: p95(samples.map(sample => sample.fullEvidenceControl)) } }))
})

it.skipIf(!NATIVE)('measures native contour and mesh jobs in direct and assisted modes', async () => {
  for (const operation of GEOMETRY_OPERATIONS) {
    const samples = []
    for (const size of [3, 4, 6, 8, 12]) {
      await using run = await openCase(`${operation}-${size}`)
      await promisify(execFile)('python', [join(REPO_ROOT, 'apps/web/tests/fixtures/iax-geometry-usage.py'),
        run.cwd, operation, String(size)], { timeout: 30_000 })
      const start = adapter.exchanges.length
      const direct = await scaffold.ctx.commands.execute(run.agent, `/iax-geometry ${operation}`, [], AbortSignal.timeout(30_000))
      expect(direct?.result.kind, direct?.result.text).toBe('success')
      const directId = direct?.result.text?.match(/geometry-results\/([0-9a-f-]{36})\//)?.[1]
      if (directId === undefined) throw new Error('The local command did not report a run ID.')
      expect(adapter.exchanges).toHaveLength(start)
      const settled = scaffold.whenTurnSettled()
      run.agent.followup(createUserMessage({ content: [{ type: 'text', text: `Run ${operation} locally.` }], source: { kind: 'user' } }))
      expect(await settled).toBe(run.agent.id)
      const exchanges = adapter.exchanges.slice(start)
      const result = JSON.parse(toolResult(exchanges)) as { run_id: string; status: string }
      expect(result.status).toBe(operation === 'mesh-check' ? 'findings' : 'complete')
      const readReport = async (id: string) => {
        const directory = join(run.cwd, '.iax', 'geometry-results', id)
        const report = await readFile(join(directory, 'report.json'), 'utf8')
        const decoded = JSON.parse(report) as { status: string; meshes?: { passed: boolean }[] }
        if (operation === 'contour-reconstruction') {
          expect(decoded).toMatchObject({ model: 'model.iam',
            diagnostics: { output: { path: 'model.iam' }, report_path: 'native-report.json' } })
          expect((await stat(join(directory, 'model.iam'))).size).toBeGreaterThan(0)
          expect((await stat(join(directory, 'native-report.json'))).size).toBeGreaterThan(0)
        }
        return decoded
      }
      const report = await readReport(result.run_id)
      expect(report.status).toBe(result.status)
      if (operation === 'mesh-check') expect(report.meshes?.map(mesh => mesh.passed))
        .toEqual(Array.from({ length: size }, (_, index) => index % 2 === 0))
      expect(normalizeReport(await readReport(directId))).toEqual(normalizeReport(report))
      samples.push({ size, directRequests: 0, direct: 0, assistedRequests: exchanges.length, assisted: total(exchanges) })
    }
    console.info(JSON.stringify({ workflow: operation, unit: 'estimated-tokens', samples,
      p95: { direct: p95(samples.map(sample => sample.direct)), assisted: p95(samples.map(sample => sample.assisted)) } }))
  }
})
