/** View events feed a logged model turn and a workspace reference through the real Web composition. */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { chromium, type Browser } from 'playwright'
import { expect, it } from 'vitest'
import { captureStableAria, compareOrRefreshGolden, launchWebScaffold, webSnapshotMode } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, REPO_ROOT } from './support.ts'

const PROVIDER = 'view-learning-test'
const SAVE = 'iax_view_save_business_reference'
const FIND = 'iax_view_find_business_references'
const DONE = 'Saved the layer review demonstration.'
const LOCAL_VALUE = 'IAX_PRIVATE_GEOMETRY_CANARY'
const MODE = webSnapshotMode()
const EXPECTED = fileURLToPath(new URL('./expected/iax-view-learning/learned.expected.md', import.meta.url))
const IAX_PACKAGES = [
  { dir: join(REPO_ROOT, 'packages/iax/views'), enabled: true },
  { dir: join(REPO_ROOT, 'packages/bundle/iax'), enabled: true },
  { dir: join(REPO_ROOT, 'packages/iax/iam/algorithm-bridge'), enabled: true },
]

it.skipIf(MODE === 'record')('offers matched local analysis execution only during its discovery turn', async () => {
  const scaffold = await launchWebScaffold({ profile: { hmr: false, packages: IAX_PACKAGES } })
  const sessionId = brandString<SessionId>('iax-analysis-turn')
  const model = { provider: PROVIDER, model: 'scripted' }
  const discovery = 'iax_analysis_discover'
  const run = 'iax_analysis_run'
  const requests: GenerateOptions[] = []
  const taskIds: string[] = []
  class AnalysisAdapter extends LlmAdapter {
    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      requests.push(options)
      const index = requests.length
      if (index === 3 || index === 4) {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      let name = discovery
      let args = JSON.stringify({ goal: 'pipe quantities', project_path: 'site.iac' })
      if (index === 2) {
        const result = options.messages.findLast(message => message.role === 'tool')?.content[0]
        if (result?.type !== 'text') throw new Error('Discovery did not return its task ID.')
        const { task_id } = JSON.parse(result.text) as { task_id: string }
        taskIds.push(task_id)
        name = run
        args = JSON.stringify({ task_id, interface: 'iac.pipe-quantities', arguments: { network_id: 'network', pipe_id: 'pipe' } })
      }
      const id = brandString<ToolCallId>(`iax-analysis-${index}`)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }
  }
  try {
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], new AnalysisAdapter()))
    const catalog = scaffold.ctx.get('iaxAlgorithms') as {
      register(domain: 'iac', provider: {
        search(): Promise<object>
        describe(): Promise<object>
        run(): Promise<object>
        measure(): Promise<object>
      }): () => void
    } | undefined
    if (catalog === undefined) throw new Error('The IAX catalog is not mounted.')
    scaffold.ctx.effect(() => catalog.register('iac', {
      search: async () => ({ entries: [] }), describe: async () => ({}), run: async () => ({}),
      measure: async () => ({ ok: true, corpus: { metrics: { length_m: 7 } } }),
    }))
    await writeFile(join(scaffold.workspaceCwd, 'site.iac'), '')
    const handle = await scaffold.ctx.agents.create({ sessionId, meta: { cwd: scaffold.workspaceCwd }, agentOptions: model })
    try {
      for (const text of ['Measure the pipe.', 'Continue with a new task.']) {
        const settled = scaffold.whenTurnSettled()
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        expect(await settled).toBe(sessionId)
      }
      expect(requests).toHaveLength(4)
      const tools = requests.map(request => request.tools?.map(tool => tool.name))
      expect(tools[0]).toContain(discovery)
      expect(tools[0]).not.toContain(run)
      expect(tools[1]).toContain(run)
      expect(tools[3]).not.toContain(run)
      expect(taskIds[0]).toBeTypeOf('string')
      const result = requests[2]?.messages.findLast(message => message.role === 'tool')?.content[0]
      expect(result?.type === 'text' ? JSON.parse(result.text) : result).toMatchObject({
        ok: true, corpus: { schema: 'iax.model-corpus/1', metrics: { length_m: 7 } },
      })
    } finally {
      await handle.dispose()
    }
  } finally {
    await scaffold.close()
  }
}, 120_000)

class DemonstrationAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async listModels(provider: string) { return [{ provider, id: 'scripted', name: 'Scripted' }] }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const learning = options.messages.flatMap(message => message.content)
      .find(block => block.type === 'text' && block.text.startsWith('请从这次视图操作示范'))
    const result = options.messages.findLast(message => message.role === 'tool')
    if (learning?.type === 'text' && (result === undefined || result.isError === true)) {
      const capture = JSON.parse(learning.text.split('\n\n').at(-1)!) as {
        id: string
        observations: { facts: { kind: string }[] }
      }
      expect(capture.observations.facts.map(fact => fact.kind)).toEqual(['selection.changed', 'edit.committed'])
      const id = brandString<ToolCallId>(result === undefined ? 'invalid-draft' : 'save-demonstration')
      const args = JSON.stringify({
        capture_id: capture.id,
        title: 'Review layer',
        intent: { text: 'Prepare selected entities for review.', evidence: [result === undefined ? 99 : 2] },
        steps: [{ text: 'Select entities and set their layer to Review.', evidence: [1, 2] }],
        rules: [],
        unknowns: ['Which entities belong on the review layer?'],
      })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: SAVE, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: SAVE, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = learning === undefined ? 'Ready for a demonstration.' : DONE
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it.skipIf(MODE === 'record')('learns recent drawing operations through the Web preview', async () => {
  const scaffold = await launchWebScaffold({
    profile: { hmr: false, packages: IAX_PACKAGES },
    extraOverlayPath: join(REPO_ROOT, 'packages/bundle/iax/model-protection.patch.yml'),
  })
  let browser: Browser | undefined
  try {
    const workspace = join(scaffold.workspaceCwd, 'workspace')
    await mkdir(workspace, { recursive: true })
    await writeFile(join(workspace, 'sheet.iaxp'), 'drawing fixture')
    const adapter = new DemonstrationAdapter()
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], adapter))
    scaffold.ctx.on('tools/post-execute', async (exec, result, next) => {
      if (exec.name !== SAVE || !result.isError) return next()
      return { kind: 'block', feedback: [{ type: 'text', text: `Details: ${LOCAL_VALUE}` }],
        info: { name: 'HarnessError', code: 'IAX_VIEW_REFERENCE_INVALID' } }
    })
    await scaffold.ctx.agentDefaultModel.saveSelection({ provider: PROVIDER, model: 'scripted' })
    browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    // The frame supplies deterministic wire events without depending on GPU availability.
    await page.route('**/IaxDrawingView.html?*', route => route.fulfill({
      contentType: 'text/html',
      body: '<script>window.Module = { HEAPU8: new Uint8Array(1024), _malloc: () => 1, _free() {}, _iamOpenBytes() {} };</script>',
    }))
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const input = page.locator('[data-composer-input]').first()
    const initialTurn = scaffold.whenTurnSettled()
    await input.fill('I will demonstrate a drawing review.')
    await input.press('Enter')
    const sessionId = await initialTurn
    const startup = await scaffold.ctx.sessions.get(sessionId)?.readEvents()
    expect(adapter.requests.length, JSON.stringify(startup?.slice(-5))).toBeGreaterThan(0)
    await page.getByText('Ready for a demonstration.', { exact: true }).waitFor({ timeout: 8000 })
    const beforeBlockedRequest = adapter.requests.length
    const agent = scaffold.ctx.agents.get(sessionId)
    if (agent === undefined) throw new Error('The protected Session has no agent.')
    const command = await scaffold.ctx.commands.execute(agent, '/iax-geometry mesh-check', [], new AbortController().signal)
    expect(command?.result.kind).toBe('error')
    expect(command?.result.text).toMatch(/^needs_input\./)
    const rawTool = await scaffold.ctx.tools.execute({
      agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: brandString<ToolCallId>('private-tool'), name: 'read', arguments: JSON.stringify({ file_path: 'sheet.iaxp' }) }],
    })
    expect(rawTool.results[0]?.result).toMatchObject({
      isError: true, error: { info: { code: 'UNKNOWN_TOOL' } },
    })
    const accepted = adapter.requests[0]!
    const user = accepted.messages.find(message => message.role === 'user')
    if (user === undefined) throw new Error('The protected request did not carry the user task.')
    for (const request of [
      { ...accepted, system: LOCAL_VALUE },
      { ...accepted, tools: [{ name: 'read', description: LOCAL_VALUE, parameters: {} }] },
      { ...accepted, messages: [...accepted.messages, { ...user, content: [{ type: 'text' as const, text: '矿'.repeat(9000) }] }] },
    ]) {
      const denied: StreamChunk[] = []
      for await (const chunk of scaffold.ctx.llm.stream(request)) denied.push(chunk)
      expect(denied).toMatchObject([{ type: 'finish', reason: { kind: 'error', failure: { code: 'IAX_MODEL_DATA_BLOCKED' } } }])
    }
    const suggested = await scaffold.hostFetch('/iax-functions/suggest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'fixture-function', sessionId, draft: LOCAL_VALUE }),
    })
    expect(suggested.ok).toBe(true)
    expect(await suggested.json()).toEqual({ values: {} })
    expect(adapter.requests).toHaveLength(beforeBlockedRequest)
    await page.locator('[data-sidebar-right-expand]').click()
    await page.locator('[data-sidebar-right-guide-entry="files"]').click()
    const handshake = page.waitForResponse(response => response.url().endsWith('/iam-drawingview/session/capability'))
    await page.locator('[data-files-entry="file"]').getByRole('button', { name: 'sheet.iaxp', exact: true }).click()
    expect((await handshake).ok()).toBe(true)

    const learn = page.getByRole('button', { name: 'Learn recent operations', exact: true })
    await learn.click()
    await expect.poll(() => page.getByText('Perform a demonstration in the view before requesting analysis.').isVisible()).toBe(true)

    const frame = page.frame({ url: /\/IaxDrawingView\.html/ })
    if (frame === null) throw new Error('Drawing preview frame did not load.')
    await frame.evaluate((localValue) => {
      const base = {
        schema: 'iax.iam.view-event/1',
        view: { id: 'drawing.browse', domain: 'drawing', mode: 'browse' },
        document: { name: 'sheet.iaxp', hasRevision: false },
      }
      parent.postMessage({ channel: 'iam-view-event', payload: {
        ...base, eventId: 'selection-1', kind: 'selection.changed', sequence: 1,
        selection: { version: 1, count: 1, refs: [{ kind: 'handle', value: localValue }] },
      } }, location.origin)
      parent.postMessage({ channel: 'iam-view-event', payload: {
        ...base, eventId: 'edit-2', kind: 'edit.committed', sequence: 2,
        edit: { operation: 'set-layer', before: 'Draft', after: localValue },
      } }, location.origin)
    }, LOCAL_VALUE)
    const learned = scaffold.whenTurnSettled()
    const release = Promise.withResolvers<undefined>()
    await page.route('**/iam-drawingview/agent/analyze', async (route) => {
      await release.promise
      await route.continue()
    }, { times: 1 })
    try {
      await learn.focus()
      expect(await learn.evaluate(button => document.activeElement === button)).toBe(true)
      await learn.press('Enter')
      await expect.poll(() => page.getByRole('button', { name: 'Submitting operations…' }).isDisabled()).toBe(true)
    } finally {
      release.resolve(undefined)
    }
    await expect.poll(() => page.getByText('Learning requested. Check the conversation for the result.').isVisible()).toBe(true)
    expect(await learned).toBe(sessionId)
    const events = await scaffold.ctx.sessions.get(sessionId)?.readEvents()
    const failures = events?.filter(event => event.type === 'assistant/attempt').map(event => event.data.stream)
    expect(failures).toEqual([])
    await page.getByText(DONE, { exact: true }).waitFor({ timeout: 8000 })
    const directory = join(workspace, '.iax/view-business-references')
    const files = await readdir(directory)
    expect(files).toHaveLength(1)
    const saved = JSON.parse(await readFile(join(directory, files[0]!), 'utf8')) as { id: string }
    expect(saved).toMatchObject({
      document: 'sheet.iaxp', status: 'draft',
      analysis: { title: 'Review layer', steps: [{ evidence: [1, 2] }] },
    })
    expect(JSON.stringify(saved)).toContain(LOCAL_VALUE)
    const sent = JSON.stringify(adapter.requests)
    expect(sent).not.toContain(LOCAL_VALUE)
    expect(sent).not.toContain('sheet.iaxp')
    expect(sent).not.toContain(workspace)
    expect(sent).toContain('Use the current capture and cite observation IDs from its demonstration.')
    expect(events?.find(event => event.type === 'tool/result' && event.data.message.isError)?.data).toMatchObject({
      error: { code: 'IAX_VIEW_REFERENCE_INVALID' },
      message: { content: [{ type: 'text', text: 'Use the current capture and cite observation IDs from its demonstration.' }] },
    })
    const find = async (args: object) => (await scaffold.ctx.tools.execute({
      agent, signal: AbortSignal.timeout(5_000),
      calls: [{ type: 'tool-call', id: brandString<ToolCallId>('find-draft'), name: FIND, arguments: JSON.stringify(args) }],
    })).results[0]?.result
    expect(await find({ operation: 'set-layer' })).toMatchObject({ isError: false, value: { matches: [saved.id] } })
    expect(await find({ operation: 'move' })).toMatchObject({ isError: false, value: { matches: [] } })
    expect(await find({ query: LOCAL_VALUE })).toMatchObject({ isError: true })
    expect([...new Set(adapter.requests.flatMap(request => request.tools?.map(tool => tool.name) ?? []))].sort()).toEqual([
      'iam_algorithm_describe', 'iam_algorithm_search',
      'iax_drawing_query', 'iax_geometry_run', 'iax_view_find_business_references', 'iax_view_save_business_reference',
    ])
    const learningRequest = adapter.requests.find(request => request.messages.some(message =>
      message.role === 'user' && String(message.source?.kind) === 'iax-view-learning'))
    if (learningRequest === undefined) throw new Error('The provider did not receive a protected learning request.')
    const blockedCount = adapter.requests.length
    const forged = learningRequest.messages.map((message) => {
      if (message.role !== 'user' || String(message.source?.kind) !== 'iax-view-learning') return message
      return { ...message, content: [{ type: 'text' as const, text: LOCAL_VALUE }] }
    })
    const deniedLearning: StreamChunk[] = []
    for await (const chunk of scaffold.ctx.llm.stream({ ...learningRequest, messages: forged })) deniedLearning.push(chunk)
    expect(deniedLearning).toMatchObject([{ type: 'finish', reason: { kind: 'error', failure: { code: 'IAX_MODEL_DATA_BLOCKED' } } }])
    expect(adapter.requests).toHaveLength(blockedCount)
    const prompt = events?.flatMap(event => event.type === 'user/message' ? event.data.content : [])
      .find(block => block.type === 'text' && block.text.startsWith('请从这次视图操作示范'))
    if (prompt?.type !== 'text') throw new Error('Learning request is missing from the Session log.')
    const instructions = prompt.text.split('\n\n').slice(0, -1).join('\n\n')
    const aria = await captureStableAria(page, '[data-iax-view-learning]', workspace)
    expect(await page.locator('[data-iax-view-learning]').evaluate(node =>
      node.clientHeight >= node.scrollHeight && node.clientWidth >= node.scrollWidth)).toBe(true)
    await compareOrRefreshGolden(EXPECTED, `## Preview\n\n${aria}\n\n## Logged learning request\n\n${instructions}\n\n## Assistant response\n\n${DONE}`, MODE)
  } finally {
    try { await browser?.close() } finally { await scaffold.close() }
  }
}, 120_000)

it.skipIf(MODE === 'record')('queries two drawing pages and compacts protected history through the Web Host', async () => {
  const scaffold = await launchWebScaffold({
    profile: { hmr: false, packages: IAX_PACKAGES },
    extraOverlayPath: join(REPO_ROOT, 'packages/bundle/iax/model-protection.patch.yml'),
  })
  const sessionId = brandString<SessionId>('iax-protected-drawing')
  const requests: GenerateOptions[] = []
  const model = { provider: PROVIDER, model: 'scripted' }
  const name = 'iax_drawing_query'
  const queryPath = '/iam-drawingview/drawing/query'
  const localCursor = 'IAX_PRIVATE_NATIVE_CURSOR'
  let pagesSeen = 0
  let querying = true

  class DrawingAdapter extends LlmAdapter {
    override async resolveModel(provider: string, id: string) {
      return { provider, id, name: id, context: { contextWindow: 128_000 } }
    }

    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      requests.push(options)
      const result = options.messages.findLast(message => message.role === 'tool')
      let args: { source: string } | { cursor: string } | undefined
      if (options.purpose !== 'compaction' && querying) {
        if (result === undefined) args = { source: 'selection' }
        else {
          expect(result.content[0]?.type).toBe('text')
          const text = result.content[0]?.type === 'text' ? result.content[0].text : ''
          const facts = JSON.parse(text) as { count: number; categories: Record<string, number>; cursor?: string }
          expect(facts).toMatchObject({ count: 1, categories: { line: 1 } })
          pagesSeen++
          if (facts.cursor !== undefined) args = { cursor: facts.cursor }
        }
      }
      if (args !== undefined) {
        const id = brandString<ToolCallId>(`drawing-page-${pagesSeen}`)
        const argumentsText = JSON.stringify(args)
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: argumentsText }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: argumentsText } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const text = options.purpose === 'compaction' ? 'Inspected two drawing pages.' : 'Finished the drawing task.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  try {
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], new DrawingAdapter()))
    await writeFile(join(scaffold.workspaceCwd, 'private-drawing.iaxp'), LOCAL_VALUE)
    const { agent } = await scaffold.ctx.agents.create({
      sessionId, meta: { cwd: scaffold.workspaceCwd }, agentOptions: model,
      setup: agentCtx => scaffold.ctx.agentPresets.mount(agentCtx, 'standard').then(() => undefined),
    })
    const connect = await scaffold.hostFetch('/iam-drawingview/session/capability', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: `dsh-resource://file/session/${sessionId}/private-drawing.iaxp` }),
    })
    expect(connect.ok).toBe(true)
    const { token } = await connect.json() as { token: string }
    const headers = { 'x-iam-capability': token, 'content-type': 'application/json' }
    const readQueue = async () => {
      const response = await scaffold.hostFetch(queryPath, { headers })
      expect(response.ok).toBe(true)
      return (await response.json() as { request: { id: string; args: Record<string, unknown> } | null }).request
    }
    await readQueue()
    const sendTask = (text: string) => {
      const settled = scaffold.whenTurnSettled()
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
      return settled
    }
    const settled = sendTask('Summarize the selected drawing entities. '
      + 'Report counts by category, keep the interpretation concise, and record the scope of the local inspection. '.repeat(8))
    for (const pageIndex of [0, 1]) {
      let pending: Awaited<ReturnType<typeof readQueue>> = null
      await expect.poll(async () => {
        pending ??= await readQueue()
        return pending?.id
      }).toBeTypeOf('string')
      const page = pending as Awaited<ReturnType<typeof readQueue>>
      if (page === null) throw new Error('The drawing query did not arrive.')
      expect(page.args.after_handle).toBe(pageIndex === 0 ? undefined : localCursor)
      const response = await scaffold.hostFetch(queryPath, {
        method: 'POST', headers,
        body: JSON.stringify({
          id: page.id,
          result: {
            document_digest: LOCAL_VALUE, selection_version: 1,
            entities: [{ class: 'AcDbLine', handle: LOCAL_VALUE, points: [[123.4506, 50, 0]] }],
            page: { next_after_handle: pageIndex === 0 ? localCursor : null },
          },
        }),
      })
      expect(response.ok).toBe(true)
    }
    expect(await settled).toBe(sessionId)
    expect(pagesSeen).toBe(2)
    expect(requests).toHaveLength(3)
    querying = false
    const compact = await scaffold.ctx.commands.execute(agent, '/compact', [], AbortSignal.timeout(10_000))
    const compactionEvents = (await agent.session.readEvents()).filter(event => event.type === 'compaction/end')
    expect(compact?.result.kind, JSON.stringify(compactionEvents)).toBe('success')
    expect(requests.some(request => request.purpose === 'compaction')).toBe(true)
    await sendTask('Continue from the drawing summary.')
    expect(JSON.stringify(requests.at(-1))).toContain('Inspected two drawing pages.')
    expect(JSON.stringify(requests)).not.toMatch(/IAX_PRIVATE|private-drawing\.iaxp|123\.4506/u)
  } finally {
    await scaffold.close()
  }
}, 120_000)

it.skipIf(MODE === 'record').each([
  { operation: 'spatial-collision-check', field: 'collision_check', conclusion: 'issues_found', category: 'penetration' },
  { operation: 'spatial-clearance-check', field: 'clearance_check', conclusion: 'conflict', category: 'conflict_interval' },
  { operation: 'regional-resource-check', field: 'resource_check', conclusion: 'below_minimum_tonnage', category: undefined },
  { operation: 'surface-change-check', field: 'surface_change', conclusion: 'cut_exceeds_limit', category: undefined },
])('records approved results for a protected $operation through the Web Host', async (parameters) => {
  const { operation, field, conclusion, category } = parameters
  const dir = await mkdtemp(join(tmpdir(), 'iax-protected-spatial-'))
  const bridge = join(dir, 'spatial.py')
  const overlay = join(dir, 'spatial.patch.yml')
  const evidence = 'ab'.repeat(16)
  await writeFile(bridge, [
    'import json, sys',
    'from pathlib import Path',
    `assert sys.argv[1:4] == ["geometry-job", "--operation", "${operation}"]`,
    'root = Path(sys.argv[sys.argv.index("--workspace") + 1])',
    'run_id = sys.argv[sys.argv.index("--run-id") + 1]',
    'output = root / ".iax" / "geometry-results" / run_id',
    'output.mkdir(parents=True)',
    `private = {"object": "${LOCAL_VALUE}", "vertices": [[123.4506, 0, 0]]}`,
    '(output / "report.json").write_text(json.dumps(private), encoding="utf-8")',
    category === undefined
      ? `print(json.dumps(dict(status="findings", ${field}="${conclusion}", tonnes=123.4506, cut_volume=123.4506, depletion={"remaining": private}, detail=private)))`
      : `print(json.dumps(dict(status="findings", ${field}="${conclusion}", spatial_findings=[{"category": "${category}", "evidence_ref": "${evidence}", "detail": private}], detail=private)))`,
  ].join('\n'))
  await writeFile(overlay, JSON.stringify([{ id: 'iam-algorithm-bridge', config: { bridge } }]))
  const sessionId = brandString<SessionId>(`iax-protected-${operation}`)
  const model = { provider: PROVIDER, model: 'scripted' }
  const name = 'iax_geometry_run'
  const requests: GenerateOptions[] = []
  const facts: object[] = []
  let runId: string | undefined

  class SpatialAdapter extends LlmAdapter {
    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      requests.push(options)
      const block = options.messages.findLast(message => message.role === 'tool')?.content[0]
      if (block?.type === 'text') facts.push(JSON.parse(block.text) as object)
      if (requests.length === 2 && block?.type === 'text') {
        runId = (JSON.parse(block.text) as { run_id?: string }).run_id
      }
      if (requests.length === (category === undefined ? 2 : 3)) {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const args = JSON.stringify(requests.length === 1 ? { operation } : { operation: 'spatial-findings', run_id: runId })
      const id = brandString<ToolCallId>(`spatial-${requests.length}`)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }
  }

  try {
    const scaffold = await launchWebScaffold({
      profile: { hmr: false, packages: IAX_PACKAGES },
      extraOverlayPath: [join(REPO_ROOT, 'packages/bundle/iax/model-protection.patch.yml'), overlay],
    })
    try {
      scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], new SpatialAdapter()))
      const { agent } = await scaffold.ctx.agents.create({
        sessionId, meta: { cwd: scaffold.workspaceCwd }, agentOptions: model,
        setup: agentCtx => scaffold.ctx.agentPresets.mount(agentCtx, 'standard').then(() => undefined),
      })
      const settled = scaffold.whenTurnSettled()
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Run the prepared check for the mine design.' }] }))
      expect(await settled).toBe(sessionId)
      expect(requests).toHaveLength(category === undefined ? 2 : 3)
      expect(runId).toMatch(/^[a-f0-9-]{36}$/u)
      const expected: object[] = [{ status: 'findings', run_id: runId, [field]: conclusion }]
      if (category !== undefined) expected.push({ status: 'findings', run_id: runId, spatial_findings: [{ category, evidence_ref: evidence }] })
      expect(facts).toEqual(expected)
      const logged = (await agent.session.readEvents()).flatMap(event => event.type === 'tool/result'
        ? event.data.message.content.flatMap(block => block.type === 'text' ? [JSON.parse(block.text) as object] : []) : [])
      expect(logged).toEqual(facts)
      expect(JSON.stringify(requests)).not.toMatch(/IAX_PRIVATE|123\.4506/u)
      const results = join(scaffold.workspaceCwd, '.iax', 'geometry-results')
      expect(await readdir(results)).toEqual([runId])
      expect(await readFile(join(results, runId!, 'report.json'), 'utf8')).toContain(LOCAL_VALUE)
    } finally {
      await scaffold.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 120_000)

it.skipIf(MODE === 'record')('resumes a long conversation and reads a workspace file in the standard IAX profile', async () => {
  const scaffold = await launchWebScaffold({ profile: { hmr: false, packages: IAX_PACKAGES } })
  const sessionId = brandString<SessionId>('iax-standard-history')
  const model = { provider: PROVIDER, model: 'scripted' }
  const history = 'Earlier text-only work. '.repeat(1100)
  expect(Buffer.byteLength(history)).toBeGreaterThan(24 * 1024)
  const fileBody = 'IAX_STANDARD_WORKSPACE_READ'
  const requests: GenerateOptions[] = []
  class StandardAdapter extends LlmAdapter {
    override async listModels(provider: string) { return [{ provider, id: model.model, name: 'Scripted' }] }

    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      requests.push(options)
      const task = options.messages.findLast(message => message.role === 'user')?.content[0]
      const result = options.messages.findLast(message => message.role === 'tool')
      const reading = task?.type === 'text' && task.text === 'Read notes.txt.'
      if (reading && result === undefined) {
        const id = brandString<ToolCallId>('standard-workspace-read')
        const name = 'read'
        const args = JSON.stringify({ file_path: 'notes.txt' })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const text = reading ? 'Read the workspace note.' : 'Ready to continue.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  try {
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], new StandardAdapter()))
    await writeFile(join(scaffold.workspaceCwd, 'notes.txt'), fileBody)
    const saved = await scaffold.ctx.agents.create({
      sessionId, meta: { cwd: scaffold.workspaceCwd }, agentOptions: model,
      setup: agentCtx => scaffold.ctx.agentPresets.mount(agentCtx, 'standard').then(() => undefined),
    })
    try {
      const settled = scaffold.whenTurnSettled()
      saved.agent.followup(createUserMessage({ content: [{ type: 'text', text: history }], source: { kind: 'user' } }))
      expect(await settled).toBe(sessionId)
      expect(requests).toHaveLength(1)
    } finally {
      await saved.dispose()
    }
    const reopened = await scaffold.ctx.agents.resume({
      resumeSessionId: sessionId, agentOptions: model,
      setup: agentCtx => scaffold.ctx.agentPresets.mount(agentCtx, 'standard').then(() => undefined),
    })
    try {
      const settled = scaffold.whenTurnSettled()
      reopened.agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'Read notes.txt.' }], source: { kind: 'user' },
      }))
      expect(await settled).toBe(sessionId)
      const events = await reopened.agent.session.readEvents()
      expect(requests, JSON.stringify(events.slice(-4))).toHaveLength(3)
      const initialTools = requests[1]?.tools?.map(tool => tool.name)
      expect(initialTools).toEqual(expect.arrayContaining(['read', 'iax_analysis_discover']))
      for (const name of ['iax_analysis_run', 'iax_algorithm_run', 'iax_geometry_measure', 'iax_program_run']) {
        expect(initialTools).not.toContain(name)
      }
      expect(requests[1]?.messages.some(message => message.content.some(block =>
        block.type === 'text' && block.text === history))).toBe(true)
      const result = requests[2]?.messages.findLast(message => message.role === 'tool')
      expect(result).not.toMatchObject({ isError: true })
      expect(JSON.stringify(result)).toContain(fileBody)
      const shell = scaffold.ctx.tools.getAll(reopened.agent).find(tool => tool.name === 'bash' || tool.name === 'pwsh')
      if (shell === undefined) throw new Error('The standard preset did not mount a shell tool.')
      const denied = await scaffold.ctx.tools.execute({
        agent: reopened.agent, signal: AbortSignal.timeout(10_000),
        calls: [{
          type: 'tool-call', id: brandString<ToolCallId>('iac-shell-denied'), name: shell.name,
          arguments: JSON.stringify({ command: 'echo SHOULD_NOT_RUN', description: 'Check shell admission' }),
        }],
      })
      expect(denied.results[0]?.result).toMatchObject({ isError: true, error: { info: { code: 'IAX_MODEL_DATA_BLOCKED' } } })
      const command = await scaffold.ctx.commands.execute(reopened.agent, '/iax-geometry mesh-check', [], AbortSignal.timeout(10_000))
      expect(command?.result.kind).toBe('error')
      expect(command?.result.text).toMatch(/^needs_input\./)
      expect(requests).toHaveLength(3)
      expect((await scaffold.ctx.agentPresets.list()).map(preset => preset.id)).toEqual(
        expect.arrayContaining(['standard', 'chat', 'minimal', 'ptc']),
      )
    } finally {
      await reopened.dispose()
    }
  } finally {
    await scaffold.close()
  }
}, 120_000)
