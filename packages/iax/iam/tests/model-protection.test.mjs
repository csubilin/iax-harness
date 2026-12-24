import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import yaml from 'js-yaml'
import { iaxRoot, sharedRoot } from './helpers.mjs'

const protection = await import(pathToFileURL(join(sharedRoot, 'lib', 'model-protection.js')).href)
const references = await import(pathToFileURL(join(sharedRoot, 'lib', 'business-references.js')).href)
const views = await import(pathToFileURL(join(sharedRoot, 'lib', 'index.js')).href)
const resolveFromViews = createRequire(join(sharedRoot, 'package.json')).resolve
const { markAgentLoopRequest } = await import(pathToFileURL(resolveFromViews('@deepseek-ai/dsh-llm')).href)

const ID = '00000000-0000-4000-8000-000000000000'

function host(maxBytes = 24 * 1024) {
  const listeners = new Map()
  const sections = []
  const ctx = {
    on(name, listener) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener])
      return () => {}
    },
    effect(fn) { return fn() },
    systemPrompt: {
      section(section) { sections.push(section); return () => {} },
      suppressRuntimeContext() { return () => {} },
    },
    tools: { guard() { return () => {} } },
  }
  protection.applyModelProtection(ctx, maxBytes)
  return {
    prompt: sections[0].text,
    listener: name => listeners.get(name)?.[0],
  }
}

async function activate(h, id = 'session-1', events = []) {
  await h.listener('agent/created')({ agent: { id, session: { readEvents: async () => events } } })
}

function tool(text, isError, toolCallId = 'call') {
  return {
    role: 'tool', source: { kind: 'tool' }, toolCallId,
    ...(isError === undefined ? {} : { isError }),
    content: [{ type: 'text', text }],
  }
}

function request(prompt, messages, overrides = {}) {
  return {
    provider: 'provider', model: 'model', sessionId: 'session-1',
    tools: [{ name: 'iax_geometry_run' }],
    messages: [
      { role: 'system', content: [{ type: 'text', text: prompt }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
      ...messages,
    ],
    ...overrides,
  }
}

async function outcome(h, options, fromLoop = true) {
  const next = () => (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })()
  const chunks = []
  for await (const chunk of h.listener('llm/stream')(fromLoop ? markAgentLoopRequest(options) : options, next)) chunks.push(chunk)
  return chunks
}

function blocked(chunks) {
  return chunks.length === 1 && chunks[0].type === 'finish'
    && chunks[0].reason.kind === 'error' && chunks[0].reason.failure.code === 'IAX_MODEL_DATA_BLOCKED'
}

test('a refused tool call and its error result do not lock a protected Session', async () => {
  const h = host()
  await activate(h)
  const call = name => ({ role: 'assistant', content: [{ type: 'tool-call', id: 'call', name, arguments: '{}' }] })
  const chunks = await outcome(h, request(h.prompt, [
    call('read'),
    tool('Error: unknown tool "read"; tools you can call directly: iax_geometry_run', true),
    call('iax_view_save_business_reference'),
    tool('Use the current capture and cite observation IDs from its demonstration.', true),
  ]))
  assert.equal(blocked(chunks), false, JSON.stringify(chunks))
})

test('tool results other than the protected digests stay blocked', async () => {
  const h = host()
  await activate(h)
  const accepted = [
    tool(JSON.stringify({ status: 'complete', run_id: ID }), false),
    tool(JSON.stringify({ status: 'needs_input' }), false),
    tool(JSON.stringify({ id: ID, status: 'draft', path: `.iax/view-business-references/${ID}.json` }), false),
    tool(JSON.stringify({ matches: [ID] }), false),
    tool(JSON.stringify({ id: ID, found: true }), false),
    tool('Error: tool call aborted before dispatch', true),
  ]
  for (const message of accepted) {
    const chunks = await outcome(h, request(h.prompt, [message]))
    assert.equal(blocked(chunks), false, message.content[0].text)
  }
  const refused = [
    tool('{"vertices":[[1,2,3]]}', false),
    tool('Error: a tool failure without the error flag', false),
    tool('Error: PRIVATE_LOCAL_PATH', true),
    tool('Error: unknown tool "read"', true),
    tool(JSON.stringify({ status: 'complete', extra: true }), false),
    tool('Error: ' + 'x'.repeat(4096), true),
    { role: 'tool', source: { kind: 'tool' }, isError: true, content: [{ type: 'text', text: 'ok' }, { type: 'text', text: 'more' }] },
  ]
  for (const message of refused) {
    const chunks = await outcome(h, request(h.prompt, [message]))
    assert.equal(blocked(chunks), true, message.content[0].text.slice(0, 80))
  }
  const call = { role: 'assistant', content: [{ type: 'tool-call', id: 'call', name: 'read', arguments: '{}' }] }
  assert.equal(blocked(await outcome(h, request(h.prompt, [
    call, tool('Error: unknown tool "read"; tools you can call directly: PRIVATE_LOCAL_PATH', true),
  ]))), true)
})

test('bounded algorithm tool results are accepted and raw data shapes stay blocked', async () => {
  const h = host()
  await activate(h)
  const exchange = (id, name, text) => [
    { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: '{}' }] },
    { role: 'tool', toolCallId: id, source: { kind: 'tool' }, content: [{ type: 'text', text }] },
  ]
  const accepted = [
    ['iam_algorithm_search', JSON.stringify({ total: 2, entries: [{ id: 'geometry.point.distance', brief: 'Measures distance.' }] })],
    ['iam_algorithm_search', JSON.stringify({ operation_count: 123, entry_count: 191, hint: 'Provide query or operation.' })],
    ['iam_algorithm_describe', JSON.stringify({ id: 'geometry.point.distance', title: 'Point distance', summary: 'S',
      inputs: [{ name: 'a', required: true, type: 'point3' }], doc: 'Use a and b.', truncated: true })],
    ['iam_algorithm_describe', JSON.stringify({ ok: false, algorithm: 'nope', refused: 'no algorithm' })],
    ['iam_algorithm_run', JSON.stringify({ ok: true, algorithm: 'geometry.point.distance', algorithm_source: 'builtin',
      result: { value: 5, nested: { length: 3 } } })],
    ['iam_algorithm_run', JSON.stringify({ ok: false, algorithm: 'x', needs_input: true,
      questions: [{ parameter: 'a', kind: 'point3', means: 'First point.', choices: ['x'], suggested: 'x' }] })],
    ['iam_algorithm_run', JSON.stringify({ ok: false, algorithm: 'x', refused: 'no native arguments' })],
  ]
  for (const [name, text] of accepted) {
    const chunks = await outcome(h, request(h.prompt, exchange('call', name, text)))
    assert.equal(blocked(chunks), false, `${name}: ${text}`)
  }
  const refused = [
    ['iam_algorithm_run', JSON.stringify({ ok: true, algorithm: 'x', result: { rings: [[[0, 0, 0]]] } })],
    ['iam_algorithm_search', JSON.stringify({ total: 9, entries: Array.from({ length: 6 }, () => ({ id: 'a', brief: 'b' })) })],
    ['iam_algorithm_search', JSON.stringify({ total: 1, entries: [{ id: 'a', brief: 'b', route: 'c' }] })],
    ['iam_algorithm_describe', JSON.stringify({ id: 'x', title: 't', summary: 's', inputs: [], doc: '', extra: 1 })],
    ['iam_algorithm_run', JSON.stringify({ ok: false, needs_input: true, questions: [{ parameter: 'a', extra: 1 }] })],
  ]
  for (const [name, text] of refused) {
    const chunks = await outcome(h, request(h.prompt, exchange('call', name, text)))
    assert.equal(blocked(chunks), true, `${name}: ${text}`)
  }
})

test('tool errors project a fixed message and keep the structured failure', async () => {
  const h = host()
  const redact = h.listener('tools/post-execute')
  const error = { message: 'PRIVATE_LOCAL_PATH', info: { name: 'HarnessError', code: 'IAX_VIEW_REFERENCE_SAVE_FAILED' } }
  const failed = { isError: true, error, content: [{ type: 'text', text: error.message }] }
  const decision = await redact({ agent: {} }, failed, async () => ({ kind: 'accept' }))
  assert.deepEqual(decision, { kind: 'accept', content: [{ type: 'text', text: 'The draft could not be saved. Check the workspace before retrying.' }] })
  const denied = { kind: 'block', feedback: failed.content, info: error.info }
  const redacted = await redact({ agent: {} }, failed, async () => denied)
  assert.deepEqual(redacted, { kind: 'block', feedback: decision.content, info: error.info })
  assert.equal(await redact({}, failed, async () => denied), denied)
})

test('invalid context budget fails profile activation', () => {
  for (const value of [0, -1, 1.5, Infinity]) {
    assert.throws(() => host(value), { code: 'IAX_MODEL_CONTEXT_CONFIG_INVALID' })
  }
  assert.throws(() => views.apply({}, { protectModelData: 'true' }), { code: 'IAX_MODEL_CONTEXT_CONFIG_INVALID' })
})

test('the provider request keeps the protected system prompt, tools, and byte budget', async () => {
  const h = host()
  await activate(h)
  assert.equal(blocked(await outcome(h, request(h.prompt, []))), false)
  assert.equal(blocked(await outcome(h, request(h.prompt, []), false)), true)
  assert.equal(blocked(await outcome(h, request(h.prompt, [], { system: 'extra' }))), true)
  assert.equal(blocked(await outcome(h, request(h.prompt, [], { purpose: 'iax-frozen-function-suggest' }))), true)
  assert.equal(blocked(await outcome(h, request(h.prompt, [], { tools: [{ name: 'read' }] }))), true)
  assert.equal(blocked(await outcome(h, request('another prompt', []))), true)
  const change = content => ({ role: 'developer', source: { kind: 'tool-registry' }, content })
  assert.equal(blocked(await outcome(h, request(h.prompt, [change([{ type: 'tool-removal', toolName: 'iax_geometry_run' }])]))), false)
  assert.equal(blocked(await outcome(h, request(h.prompt, [change([{ type: 'text', text: 'PRIVATE_LOCAL_PATH' }])]))), true)
  const base = request(h.prompt, [])
  const used = Buffer.byteLength(JSON.stringify([base.messages, base.tools, base.toolHistory, base.stop]))
  const tight = host(used + 20)
  await activate(tight)
  assert.equal(blocked(await outcome(tight, base)), false)
  assert.equal(blocked(await outcome(tight, request(tight.prompt, [tool(JSON.stringify({ status: 'complete', run_id: ID }), false)]))), true)
})

test('a Session with an older system prompt stays blocked until a new Session starts', async () => {
  const h = host()
  const old = [{
    type: 'system/message',
    data: { message: { role: 'system', content: [{ type: 'text', text: 'You are an older assistant.' }] } },
  }]
  await activate(h, 'legacy', old)
  const options = { ...request(h.prompt, []), sessionId: 'legacy' }
  assert.equal(blocked(await outcome(h, options)), true)
  await assert.rejects(
    h.listener('agent/pre-step')({ agent: { id: 'legacy', session: { readEvents: async () => old } } },
      async () => ({ kind: 'enter', messages: [] })),
    { code: 'IAX_MODEL_DATA_BLOCKED' },
  )
  await activate(h, 'fresh', [])
  const chunks = await outcome(h, { ...request(h.prompt, []), sessionId: 'fresh' })
  assert.equal(blocked(chunks), false)
})

test('a live protected Session rejoins after a plugin reload', async () => {
  const h = host()
  const events = [{
    type: 'system/message',
    data: { message: { role: 'system', content: [{ type: 'text', text: h.prompt }] } },
  }]
  const agent = { id: 'reloaded', session: { readEvents: async () => events } }
  const decision = await h.listener('agent/pre-step')({ agent },
    async () => ({ kind: 'enter', messages: [] }))
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
  assert.equal(blocked(await outcome(h, { ...request(h.prompt, []), sessionId: 'reloaded' })), false)
})

test('pre-step drops injected context and refuses user attachments', async () => {
  const h = host()
  await activate(h)
  const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }
  const notice = { role: 'user', source: { kind: 'iam-view' }, content: [{ type: 'text', text: 'view summary' }] }
  const decision = await h.listener('agent/pre-step')({ agent: { id: 'session-1' } },
    async () => ({ kind: 'enter', messages: [user, notice] }))
  assert.deepEqual(decision.messages, [user])
  const attachment = { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', data: 'AA==' }] }
  await assert.rejects(
    h.listener('agent/pre-step')({ agent: { id: 'session-1' } }, async () => ({ kind: 'enter', messages: [attachment] })),
    { code: 'IAX_MODEL_DATA_BLOCKED' },
  )
})

test('the learning projection passes its own replay validator without local evidence', () => {
  const facts = Array.from({ length: 60 }, (_, index) => ({
    id: index + 1,
    kind: index % 2 === 0 ? 'selection.changed' : 'edit.committed',
    source: index === 31 ? 'native' : 'wasm',
    instance: `editor-instance-${index % 2}`,
    eventId: `event-${index}`,
    sequence: index + 1,
    ...(index % 2 === 0
      ? { selection: { version: index, count: 5000, complete: true, truncated: true, refs: [{ kind: 'handle', value: 'LOCAL_REF' }] } }
      : { edit: { operation: 'set-layer', before: 'Draft', after: 'LOCAL_TEXT', truncated: false, refs: [] } }),
  }))
  const state = {
    sessionId: 'session-1',
    operations: { snapshot: () => ({ facts, omitted: 0 }), rejected: 2 },
    gaps: { droppedFacts: 3 },
  }
  const capture = new references.ViewBusinessReferences().capture(
    state, 'drawing', { realRoot: 'C:/workspace', path: 'C:/workspace/sheet.iaxp' },
  )
  assert.ok(capture !== null)
  assert.equal(references.isViewLearningPrompt(capture.prompt), true)
  assert.ok(Buffer.byteLength(capture.prompt) <= 8 * 1024)
  for (const local of ['LOCAL_REF', 'LOCAL_TEXT', 'editor-instance', 'sheet.iaxp', 'event-']) {
    assert.equal(capture.prompt.includes(local), false, local)
  }
  const projected = JSON.parse(capture.prompt.slice(capture.prompt.lastIndexOf('\n\n') + 2))
  assert.equal(projected.observations.facts.length, 30)
  assert.equal(projected.observations.omitted, 30)
  assert.equal(projected.reportedDrops, 3)
  assert.equal(projected.rejected, 2)
  assert.equal(projected.observations.facts[0].source, undefined)
  assert.equal(projected.observations.facts[0].complete, undefined)
  assert.equal(projected.observations.facts[0].truncated, true)
  assert.equal(projected.observations.facts[0].editor, 1)
  assert.equal(projected.observations.facts[1].source, 'native')
  assert.equal(projected.observations.facts[1].truncated, undefined)
  const singleState = {
    ...state,
    operations: {
      snapshot: () => ({ facts: facts.slice(-2).map(fact => ({ ...fact, instance: 'only' })), omitted: 0 }),
      rejected: 0,
    },
  }
  const single = new references.ViewBusinessReferences().capture(
    singleState, 'drawing', { realRoot: 'C:/workspace', path: 'C:/workspace/sheet.iaxp' },
  )
  assert.ok(single !== null)
  assert.equal(references.isViewLearningPrompt(single.prompt), true)
  const singleFacts = JSON.parse(single.prompt.slice(single.prompt.lastIndexOf('\n\n') + 2)).observations.facts
  assert.equal(singleFacts.every(fact => fact.editor === undefined), true)
})

test('the find tool appears only when the workspace holds a saved draft', async () => {
  const root = mkdtempSync(join(tmpdir(), 'iax-references-'))
  try {
    const directory = join(root, '.iax', 'view-business-references')
    assert.equal(await references.workspaceHasReferences(root), false)
    mkdirSync(directory, { recursive: true })
    assert.equal(await references.workspaceHasReferences(root), false)
    writeFileSync(join(directory, `${ID}.json`), '{}')
    assert.equal(await references.workspaceHasReferences(root), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('protected algorithm tools render compact JSON, matching the validator byte caps', async () => {
  const algorithmTools = await import(pathToFileURL(join(sharedRoot, '..', 'iam', 'algorithm-bridge', 'lib', 'tools.js')).href)
  const sample = { ok: true, message: 'x'.repeat(100), values: [1, 2, 3] }
  for (const factory of [algorithmTools.algorithmSearchTool, algorithmTools.algorithmDescribeTool, algorithmTools.algorithmRunTool]) {
    const protectedTool = factory({}, undefined, () => true)
    assert.equal(protectedTool.output.render({}, sample)[0].text, JSON.stringify(sample))
    const fullTool = factory({})
    assert.match(fullTool.output.render({}, sample)[0].text, /\n  "ok": true/)
  }
})

test('the optional protection patch owns the tool allow list and preset exclusions', () => {
  const bundle = join(iaxRoot, '..', 'bundle', 'iax')
  const standard = yaml.load(readFileSync(join(bundle, 'cordis.patch.yml'), 'utf8'))
  const patch = yaml.load(readFileSync(join(bundle, 'model-protection.patch.yml'), 'utf8'))
  assert.deepEqual(standard.find(entry => entry?.id === 'iax-views').config, { shareViewNotices: false })
  assert.equal(patch.find(entry => entry?.id === 'iax-views').config.protectModelData, true)
  assert.equal(standard.some(entry => entry?.id === 'tool-registry-native'), false)
  const registry = patch.find(entry => entry?.id === 'tool-registry-native')
  assert.deepEqual([...registry.config.allow].sort(), [...protection.PROTECTED_TOOLS].sort())
  const disabled = new Set(patch.filter(entry => entry?.disabled === true).map(entry => entry.id))
  for (const id of ['preset-chat', 'preset-minimal', 'preset-ptc']) {
    assert.ok(disabled.has(id), `${id} declares a complete persona or tool registry that conflicts with protection`)
    assert.equal(standard.some(entry => entry?.id === id), false)
  }
})

test('the compaction auxiliary call and its checkpoint stay inside the protected policy', async () => {
  const h = host()
  await activate(h)
  const instruction = {
    role: 'user',
    content: [{ type: 'text', text: 'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary.' }],
  }
  assert.equal(blocked(await outcome(h, request(h.prompt, [instruction], { purpose: 'compaction' }))), false)
  assert.equal(blocked(await outcome(h, request(h.prompt, [], { purpose: 'compaction' }))), true)
  assert.equal(blocked(await outcome(h, request(h.prompt, [instruction], { purpose: 'session-title' }))), true)
  const raw = tool('{"vertices":[[1,2,3]]}', false)
  assert.equal(blocked(await outcome(h, request(h.prompt, [raw, instruction], { purpose: 'compaction' }))), true)
  const checkpoint = {
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'c1' },
    content: [{ type: 'text', text: 'This is an automatically generated checkpoint condensing an earlier span.' }],
  }
  assert.equal(blocked(await outcome(h, request(h.prompt, [checkpoint]))), false)
  const imageCheckpoint = { ...checkpoint, content: [{ type: 'image', data: 'AA==' }] }
  assert.equal(blocked(await outcome(h, request(h.prompt, [imageCheckpoint]))), true)
})

test('algorithm corpus results are accepted within the contract and raw variants stay blocked', async () => {
  const h = host()
  await activate(h)
  const exchange = (name, value) => [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call', name, arguments: '{}' }] },
    tool(JSON.stringify(value), false),
  ]
  const corpus = {
    schema: 'iax.model-corpus/1',
    source: { kind: 'algorithm', id: 'geometry.point.distance' },
    summary: 'Distance computed locally.',
  }
  const accepted = [
    ['iam_algorithm_run', { ok: true, algorithm: 'geometry.point.distance', corpus }],
    ['iam_algorithm_run', {
      ok: true,
      algorithm: 'geometry.point.distance',
      corpus: {
        ...corpus,
        metrics: { value: 5, rings: { length: 10 }, nested: { ok: true } },
        findings: [{ id: 'v', pass: true, value: 1 }, 'checked'],
        warnings: ['w'],
        artifacts: [{ id: 'a'.repeat(16), role: 'report' }],
        truncated: true,
      },
    }],
    ['iam_algorithm_describe', {
      id: 'geometry.point.distance', title: 'T', summary: 'S', inputs: [], doc: '',
      corpus: { schema: 'iax.model-corpus/1', projection: 'auto' },
    }],
    ['iam_algorithm_describe', {
      id: 'geometry.point.distance', title: 'T', summary: 'S', inputs: [], doc: '',
      corpus: { schema: 'iax.model-corpus/1', projection: { metrics: 'metrics', findings: 'verdicts' } },
    }],
  ]
  for (const [name, value] of accepted) {
    assert.equal(blocked(await outcome(h, request(h.prompt, exchange(name, value)))), false, JSON.stringify(value))
  }
  const refused = [
    ['iam_algorithm_run', { ok: true, algorithm: 'x', corpus: { ...corpus, schema: 'iax.model-corpus/2' } }],
    ['iam_algorithm_run', { ok: true, algorithm: 'x', corpus: { ...corpus, metrics: { rings: [[0, 0, 0]] } } }],
    ['iam_algorithm_run', { ok: true, algorithm: 'x', corpus: { ...corpus, extra: 1 } }],
    ['iam_algorithm_run', { ok: true, algorithm: 'x', corpus: { ...corpus, summary: 'x'.repeat(2001) } }],
    ['iam_algorithm_run', { ok: true, algorithm: 'x', corpus: { schema: 'iax.model-corpus/1', summary: 's' } }],
    ['iam_algorithm_describe', {
      id: 'x', title: 'T', summary: 'S', inputs: [], doc: '',
      corpus: { schema: 'iax.model-corpus/1', projection: { metrics: 'a..b' } },
    }],
    ['iam_algorithm_describe', {
      id: 'x', title: 'T', summary: 'S', inputs: [], doc: '',
      corpus: { schema: 'iax.model-corpus/1', projection: { extra: 'metrics' } },
    }],
  ]
  for (const [name, value] of refused) {
    assert.equal(blocked(await outcome(h, request(h.prompt, exchange(name, value)))), true, JSON.stringify(value))
  }
})

test('corpus-first geometry tools accept bounded results and refuse raw payloads', async () => {
  const h = host()
  await activate(h)
  const exchange = (name, value) => [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call', name, arguments: '{}' }] },
    tool(JSON.stringify(value), false),
  ]
  const toolCorpus = id => ({
    schema: 'iax.model-corpus/1',
    source: { kind: 'tool', id },
    summary: 'Bounded local summary.',
    metrics: { count: 2 },
    findings: ['first item'],
  })
  const programCorpus = {
    schema: 'iax.model-corpus/1',
    source: { kind: 'program', id: 'iam_program_run' },
    summary: 'Program completed locally.',
    metrics: { value: 5 },
  }
  const workflowCorpus = {
    schema: 'iax.model-corpus/1',
    source: { kind: 'capability', id: 'orebody-model', version: '1.0.0' },
    summary: 'Workflow completed locally.',
    findings: [{ id: 'row', pass: true }],
  }
  const accepted = [
    ['iam_mine_describe', { ok: true, corpus: toolCorpus('iam_mine_describe') }],
    ['describe_drawing', { ok: true, corpus: toolCorpus('describe_drawing') }],
    ['iam_mine_describe', { ok: false, refused: 'the project could not be opened' }],
    ['iam_program_run', { ok: true, exit_code: 0, corpus: programCorpus }],
    ['iam_program_run', {
      ok: true, exit_code: 0, corpus: programCorpus,
      record: { recorded: true, id: ID },
    }],
    ['iam_program_run', { ok: false, exit_code: 3, corpus: programCorpus }],
    ['iam_program_run', {
      ok: false, needs_input: true, algorithm: 'x', refused: 'missing required inputs: a',
      questions: [{ parameter: 'a', kind: 'point3', means: 'First point.', choices: ['p'], suggested: 'p' }],
    }],
    ['iam_workflow_run', { ok: true, workflow: 'orebody-model', corpus: workflowCorpus }],
    ['iam_workflow_run', {
      ok: false, workflow: 'orebody-model', needs_input: true,
      questions: [{ parameter: 'metal', choices: ['Cu', 'Au'] }],
      refused: 'missing required inputs: metal',
    }],
    ['iam_workflow_run', { ok: false, workflow: 'orebody-model', refused: 'workflow refused the request' }],
  ]
  for (const [name, value] of accepted) {
    assert.equal(blocked(await outcome(h, request(h.prompt, exchange(name, value)))), false, `${name}: ${JSON.stringify(value)}`)
  }
  const refused = [
    ['iam_mine_describe', { project: 'C:/private/mine.iam', features: [{ id: 1, geometry_ids: ['g'] }] }],
    ['describe_drawing', { entities: [{ handle: 'A1', text: { insertion: [1, 2, 0] } }] }],
    ['iam_program_run', { ok: true, exit_code: 0, stdout: '{"coordinates":[[1,2,3]]}', stderr: '' }],
    ['iam_program_run', { ok: true, exit_code: 0 }],
    ['iam_program_run', { ok: true, exit_code: 0, corpus: programCorpus, record: { directory: 'C:/private' } }],
    ['iam_program_run', { ok: false, needs_input: true }],
    ['iam_workflow_run', { ok: true, workflow: 'orebody-model', report: { rows: [[1, 2, 3]] } }],
    ['iam_workflow_run', { ok: true, workflow: 'orebody-model' }],
    ['iam_workflow_run', { ok: false, workflow: 'orebody-model', refused: 'nope', corpus: workflowCorpus }],
  ]
  for (const [name, value] of refused) {
    assert.equal(blocked(await outcome(h, request(h.prompt, exchange(name, value)))), true, `${name}: ${JSON.stringify(value)}`)
  }
})
