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
const { markAgentLoopRequest, markCompactionRequest } = await import(pathToFileURL(resolveFromViews('@deepseek-ai/dsh-llm')).href)

const ID = '00000000-0000-4000-8000-000000000000'
const EVIDENCE = '00000000000000000000000000000000'

function host(maxBytes = 24 * 1024, limits) {
  const listeners = new Map()
  const sections = []
  let guard
  const ctx = {
    on(name, listener, options) {
      const previous = listeners.get(name) ?? []
      listeners.set(name, options?.prepend ? [listener, ...previous] : [...previous, listener])
      return () => {}
    },
    effect(fn) { return fn() },
    systemPrompt: {
      section(section) { sections.push(section); return () => {} },
      suppressRuntimeContext() { return () => {} },
    },
    tools: { guard(check) { guard = check; return () => {} } },
  }
  protection.applyModelProtection(ctx, maxBytes, undefined, undefined, limits)
  return {
    prompt: sections[0].text,
    listener: name => listeners.get(name)?.[0],
    checkTool: name => guard({ name, agent: { id: 'session-1' } }),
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

async function outcome(h, options, fromLoop = true, usage) {
  const next = () => (async function* () {
    if (usage !== undefined) yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  const chunks = []
  for await (const chunk of h.listener('llm/stream')(fromLoop ? (options.purpose === 'compaction' ? markCompactionRequest(options) : markAgentLoopRequest(options)) : options, next)) chunks.push(chunk)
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
    ['iax_geometry_run', tool(JSON.stringify({ status: 'complete', run_id: ID }), false)],
    ['iax_geometry_run', tool(JSON.stringify({ status: 'findings', run_id: ID, collision_check: 'issues_found' }), false)],
    ['iax_geometry_run', tool(JSON.stringify({ status: 'partial', run_id: ID, spatial_findings: [] }), false)],
    ['iax_geometry_run', tool(JSON.stringify({ status: 'findings', run_id: ID,
      spatial_findings: [{ category: 'penetration', evidence_ref: EVIDENCE }] }), false)],
    ['iax_geometry_run', tool(JSON.stringify({ status: 'findings', run_id: ID, clearance_check: 'critical' }), false)],
    ['iax_geometry_run', tool(JSON.stringify({ status: 'findings', run_id: ID,
      spatial_findings: [{ category: 'possible_interval', evidence_ref: EVIDENCE }] }), false)],
    ['iax_geometry_run', tool(JSON.stringify({ status: 'findings', run_id: ID, surface_change: 'cut_exceeds_limit' }), false)],
    ['iax_geometry_run', tool(JSON.stringify({ status: 'partial', run_id: ID, surface_change: 'insufficient_coverage' }), false)],
    ['iax_geometry_run', tool(JSON.stringify({ status: 'complete', run_id: ID, resource_check: 'meets_minimum_tonnage' }), false)],
    ['iax_geometry_run', tool(JSON.stringify({ status: 'findings', run_id: ID, resource_check: 'below_minimum_tonnage' }), false)],
    ['iax_geometry_run', tool(JSON.stringify({ status: 'needs_input' }), false)],
    ['iax_view_save_business_reference', tool(JSON.stringify({ id: ID, status: 'draft', path: `.iax/view-business-references/${ID}.json` }), false)],
    ['iax_view_find_business_references', tool(JSON.stringify({ matches: [ID] }), false)],
    ['iax_view_find_business_references', tool(JSON.stringify({ id: ID, found: true }), false)],
    ['iax_geometry_run', tool('Error: tool call aborted before dispatch', true)],
  ]
  for (const [name, message] of accepted) {
    const call = { role: 'assistant', content: [{ type: 'tool-call', id: 'call', name, arguments: '{}' }] }
    const chunks = await outcome(h, request(h.prompt, [call, message]))
    assert.equal(blocked(chunks), false, message.content[0].text)
  }
  const refused = [
    tool('{"vertices":[[1,2,3]]}', false),
    tool('Error: a tool failure without the error flag', false),
    tool('Error: PRIVATE_LOCAL_PATH', true),
    tool('Error: unknown tool "read"', true),
    tool(JSON.stringify({ status: 'complete', extra: true }), false),
    tool(JSON.stringify({ status: 'complete', run_id: ID, collision_check: 'undetermined' }), false),
    tool(JSON.stringify({ status: 'findings', run_id: ID, collision_check: 'issues_found', counts: { penetration: 2 } }), false),
    tool(JSON.stringify({ status: 'findings', run_id: ID,
      spatial_findings: [{ category: 'penetration', evidence_ref: EVIDENCE, vertices: [[1, 2, 3]] }] }), false),
    tool(JSON.stringify({ status: 'findings', run_id: ID,
      spatial_findings: [{ category: 'private-pit.iam', evidence_ref: EVIDENCE }] }), false),
    tool(JSON.stringify({ status: 'findings', run_id: ID, clearance_check: 'conflict', station_m: 2.5 }), false),
    tool(JSON.stringify({ status: 'complete', run_id: ID, surface_change: 'insufficient_coverage' }), false),
    tool(JSON.stringify({ status: 'findings', run_id: ID, surface_change: 'cut_exceeds_limit', cut_volume: 200 }), false),
    tool(JSON.stringify({ status: 'findings', run_id: ID, surface_change: 'private-surface.iam' }), false),
    tool(JSON.stringify({ status: 'findings', surface_change: 'cut_exceeds_limit' }), false),
    tool('Error: ' + 'x'.repeat(4096), true),
    { role: 'tool', source: { kind: 'tool' }, isError: true, content: [{ type: 'text', text: 'ok' }, { type: 'text', text: 'more' }] },
  ]
  for (const message of refused) {
    const chunks = await outcome(h, request(h.prompt, [message]))
    assert.equal(blocked(chunks), true, message.content[0].text.slice(0, 80))
  }
  for (const result of [
    { status: 'complete', run_id: ID, resource_check: 'below_minimum_tonnage' },
    { status: 'complete', run_id: ID, resource_check: 'meets_minimum_tonnage', tonnes: 12 },
    { status: 'findings', run_id: ID, resource_check: 'below_minimum_tonnage', curve: [] },
  ]) {
    const call = { role: 'assistant', content: [{ type: 'tool-call', id: 'call', name: 'iax_geometry_run', arguments: '{}' }] }
    assert.equal(blocked(await outcome(h, request(h.prompt, [call, tool(JSON.stringify(result), false)]))), true)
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
  assert.equal(blocked(await outcome(h, request(h.prompt, [instruction], { purpose: 'compaction' }), false)), true)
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

test('protected drawing pages admit only category counts and their local cursor', async () => {
  const h = host()
  await activate(h)
  const exchange = (name, value) => [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call', name, arguments: '{}' }] },
    tool(JSON.stringify(value), false),
  ]
  const page = { count: 2, categories: { text: 2 }, cursor: ID }
  assert.equal(blocked(await outcome(h, request(h.prompt, exchange('iax_drawing_query', page)))), false)
  for (const value of [
    { ...page, categories: { x: 2 } },
    { ...page, cursor: 'C:/local/drawing.iaxp' },
    { ...page, categories: { text: 3 } },
    { ...page, categories: { text: 1.5 } },
  ]) {
    assert.equal(blocked(await outcome(h, request(h.prompt, exchange('iax_drawing_query', value)))), true)
  }
  for (const name of ['describe_drawing', 'iam_mine_describe', 'iam_program_run', 'iam_workflow_run', 'iam_algorithm_run']) {
    assert.equal(blocked(await outcome(h, request(h.prompt, exchange(name, page)))), true)
    assert.equal(blocked(await outcome(h, request(h.prompt, [], { tools: [{ name }] }))), true)
  }
})

test('protected project facts are bounded and admit no geometry or paths', async () => {
  const h = host()
  await activate(h)
  const exchange = (value) => [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call', name: 'iax_project_run', arguments: '{}' }] },
    tool(JSON.stringify(value), false),
  ]
  for (const value of [
    { status: 'complete', run_id: ID, documents: { mine: 'iam', building: 'iaa' }, revisions: { mine: '1', building: '3' } },
    { status: 'complete', run_id: ID, objects: ['tunnel-shell-001'], next_offset: 16, next_cursor: null },
    { status: 'complete', run_id: ID, objects: ['block-a/83'], next_offset: null, next_cursor: 'ZDE' },
    { status: 'complete', run_id: ID, fields: { id: 'slab-ground', area_m2: 54.5, open: false } },
    { status: 'complete', run_id: ID, relation: 'penetration' },
    { status: 'partial', run_id: ID, relation: 'undetermined' },
    { status: 'complete', run_id: ID, distance_m: 6, intersects: false },
    { status: 'complete', run_id: ID, area_m2: 116.4, volume_m3: 10.8 },
    { status: 'complete', run_id: ID, segments: 22, length_m: 415.4, loops: 5, closed_loops: 2, area_m2: 1650, has_intersection: true },
    { status: 'complete', run_id: ID, cut_volume_m3: 931.07, fill_volume_m3: 1047.63, net_volume_m3: -116.56, overlap_area_m2: 1346.19, coverage_ratio: 0.897 },
    { status: 'needs_input' },
    { status: 'unavailable' },
  ]) {
    assert.equal(blocked(await outcome(h, request(h.prompt, exchange(value)))), false, JSON.stringify(value))
  }
  assert.equal(h.checkTool('iax_project_run'), undefined)
  for (const value of [
    { status: 'complete', run_id: ID, documents: { mine: 'bogus' }, revisions: { mine: '1' } },
    { status: 'complete', run_id: ID, documents: { mine: 'iam' }, revisions: { mine: 'C:/private' } },
    { status: 'complete', run_id: ID, objects: ['x'], next_offset: 1, next_cursor: null, vertices: [] },
    { status: 'complete', run_id: ID, objects: ['C:/private/site.iamh'], next_offset: null, next_cursor: null },
    { status: 'complete', run_id: ID, objects: ['/etc/passwd'], next_offset: null, next_cursor: null },
    { status: 'complete', run_id: ID, objects: ['a..b'], next_offset: null, next_cursor: null },
    { status: 'complete', run_id: ID, objects: ['a'], next_offset: null, next_cursor: 'bad cursor!' },
    { status: 'complete', run_id: ID, fields: { 'Bad Key': 1 } },
    { status: 'complete', run_id: ID, fields: { coordinates: [1, 2, 3] } },
    { status: 'complete', run_id: ID, relation: 'unknown' },
    { status: 'complete', run_id: ID, distance_m: -1, intersects: false },
    { status: 'complete', run_id: ID, area_m2: 1, path: 'C:/private/project.json' },
    { status: 'complete', run_id: ID, distance_m: 6, intersects: false, geometry: [[0, 0, 0]] },
    { status: 'complete', run_id: ID, segments: 22, length_m: 415.4, loops: 5, closed_loops: 2, area_m2: 1650, has_intersection: true, coordinates: [1, 2, 3] },
    { status: 'complete', run_id: ID, segments: -1, length_m: 1, loops: 1, closed_loops: 1, area_m2: 1, has_intersection: true },
    { status: 'complete', run_id: ID, cut_volume_m3: 1, fill_volume_m3: 1, net_volume_m3: 0, overlap_area_m2: 1, coverage_ratio: 1.5 },
    { status: 'complete', run_id: ID, objects: Array(16).fill('a'.repeat(200)), next_offset: null, next_cursor: null },
    { status: 'needs_input', message: 'C:/private/project.json' },
  ]) {
    assert.equal(blocked(await outcome(h, request(h.prompt, exchange(value)))), true, JSON.stringify(value))
  }
})

test('protected input blocks literal geometry while allowing a task description', async () => {
  const h = host()
  await activate(h)
  for (const text of ['Check the drawing at C:/private/site.iaxp', 'Compare (12.4, 43.2, 90)', 'Analyze the vertices from sheet.dxf']) {
    const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
    await assert.rejects(h.listener('agent/pre-step')({ agent: { id: 'session-1' } },
      async () => ({ kind: 'enter', messages: [user] })), { code: 'IAX_MODEL_DATA_BLOCKED' })
    assert.equal(blocked(await outcome(h, request(h.prompt, [user]))), true)
  }
  assert.equal(blocked(await outcome(h, request(h.prompt, [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '检查当前选区中的管线。' }] },
  ]))), false)
})

test('a protected turn charges reported input including cache reads and renews its budget on the next turn', async () => {
  const h = host(24 * 1024, { requests: 2, inputTokens: 1000 })
  await activate(h)
  const session = { id: 'session-1' }
  const event = h.listener('session/event')
  event(session, { type: 'turn/start' })
  const send = (usage) => outcome(h, request(h.prompt, []), true, usage)
  assert.equal(blocked(await send({ inputTokens: 700, cacheReadTokens: 300, outputTokens: 1 })), false)
  assert.equal(blocked(await send()), true)
  event(session, { type: 'turn/end' })
  event(session, { type: 'turn/start' })
  assert.equal(blocked(await send()), false)
  assert.equal(blocked(await send()), false)
  assert.equal(blocked(await send()), true)
})

test('protected catalog lookups and prepared jobs share a per-turn compute budget', async () => {
  const h = host(24 * 1024, { requests: 2, inputTokens: 1000 })
  const session = { id: 'session-1' }
  const event = h.listener('session/event')
  event(session, { type: 'turn/start' })
  assert.equal(h.checkTool('iam_algorithm_search'), undefined)
  assert.equal(h.checkTool('iam_algorithm_describe'), undefined)
  assert.equal(h.checkTool('iax_geometry_run').info.code, 'IAX_MODEL_DATA_BLOCKED')
  event(session, { type: 'turn/end' })
  event(session, { type: 'turn/start' })
  assert.equal(h.checkTool('iax_geometry_run'), undefined)
})
