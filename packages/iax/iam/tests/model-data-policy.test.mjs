import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { sharedRoot } from './helpers.mjs'

const policy = await import(pathToFileURL(join(sharedRoot, 'lib', 'model-data-policy.js')).href)
const views = await import(pathToFileURL(join(sharedRoot, 'lib', 'index.js')).href)

function host({ sessions } = {}) {
  const listeners = new Map()
  const guards = []
  const services = {}
  const ctx = {
    on(name, listener) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener])
      return () => {}
    },
    effect(fn) { return fn() ?? (() => {}) },
    systemPrompt: {
      sections: [],
      section(section) { this.sections.push(section); return () => {} },
      suppressRuntimeContext() { return () => {} },
      getSectionOrder() { return 0 },
    },
    tools: {
      guard(guard) { guards.push(guard); return () => {} },
      register() { return () => {} },
    },
    provide(name, value) { services[name] = value },
    get(name) { return services[name] },
    inject(deps, fn) {
      fn(deps.includes('sessions') ? { sessions } : {})
      return () => {}
    },
    services,
    webServer: { register() { return () => {} } },
  }
  return {
    ctx,
    listeners,
    guards,
    services,
    guard: exec => guards.map(guard => guard(exec)).find(result => result !== undefined),
  }
}

function call(name, args) {
  return { name, arguments: args, callId: 'call', signal: new AbortController().signal }
}

const prompt = 'Use local tools.'
const request = (overrides = {}) => ({
  provider: 'provider',
  model: 'model',
  sessionId: 'session-1',
  messages: [{ role: 'system', content: [{ type: 'text', text: prompt }] }],
  ...overrides,
})

async function runStream(h, options) {
  const next = () => (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })()
  const chunks = []
  for await (const chunk of h.listeners.get('llm/stream')[0](options, next)) chunks.push(chunk)
  return chunks
}

test('ordinary file tools stay away from geometry documents and protected directories', () => {
  const h = host()
  policy.applyModelDataPolicy(h.ctx, {
    code: 'IAX_MODEL_DATA_BLOCKED',
    files: policy.geometryFilePolicy({ directories: ['secret/geometry', 'C:/vault'] }),
  })
  const denied = [
    ['read', { file_path: 'C:\\work\\sheet.iaxp' }],
    ['read', { file_path: 'models/PLAN.IAMH' }],
    ['read_image', { file_path: 'exports/plan.dwg' }],
    ['read', { file_path: 'C:/vault/note.md' }],
    ['read', { file_path: 'secret/geometry/nested/note.txt' }],
    ['grep', { pattern: 'layer', path: 'data/site.iam' }],
    ['grep', { pattern: 'layer', include: '*.iaxp' }],
    ['grep', { pattern: 'layer', include: '*.{txt,dxf}' }],
    ['glob', { pattern: '**/*', path: 'secret/geometry' }],
  ]
  for (const [name, args] of denied) {
    const denial = h.guard(call(name, args))
    assert.ok(denial, `${name} ${JSON.stringify(args)}`)
    assert.equal(denial.info?.code, 'IAX_MODEL_DATA_BLOCKED')
    assert.match(denial.reason, /Geometry and spatial documents stay local/u)
  }
  const allowed = [
    ['read', { file_path: 'src/notes.txt' }],
    ['read', { file_path: 'report.pdf' }],
    ['read', { file_path: 'secret/geometry/../notes.txt' }],
    ['grep', { pattern: 'layer' }],
    ['grep', { pattern: 'layer', path: 'src' }],
    ['grep', { pattern: 'layer', include: '*.ts' }],
    ['glob', { pattern: '**/*.iaxp' }],
    ['write', { file_path: 'sheet.iaxp' }],
    ['pwsh', { command: 'cat sheet.iaxp' }],
  ]
  for (const [name, args] of allowed) {
    assert.equal(h.guard(call(name, args)), undefined, `${name} ${JSON.stringify(args)}`)
  }
})

test('an explicit empty rule list disables the geometry extension guard', () => {
  const h = host()
  policy.applyModelDataPolicy(h.ctx, {
    code: 'IAX_MODEL_DATA_BLOCKED',
    files: policy.geometryFilePolicy({ extensions: [] }),
  })
  assert.equal(h.guard(call('read', { file_path: 'sheet.iaxp' })), undefined)
  assert.equal(policy.geometryPathDenied('sheet.iaxp', policy.geometryFilePolicy()), true)
  assert.equal(policy.geometryPathDenied('notes.txt', policy.geometryFilePolicy()), false)
})

test('the ordinary IAX profile installs the gateway and the geometry file guard', async () => {
  const h = host()
  views.apply(h.ctx, { shareViewNotices: false, geometryExtensions: ['step'], geometryDirectories: ['vault'] })
  assert.equal(h.listeners.get('llm/stream')?.length, 1)
  assert.equal(h.guards.length, 1)
  assert.equal(h.guard(call('read', { file_path: 'part.step' }))?.info?.code, 'IAX_MODEL_DATA_BLOCKED')
  assert.equal(h.guard(call('read', { file_path: 'vault/notes.txt' }))?.info?.code, 'IAX_MODEL_DATA_BLOCKED')
  assert.equal(h.guard(call('read', { file_path: 'src/app.ts' })), undefined)
  const chunks = await runStream(h, request())
  assert.equal(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'stop'), true)
  assert.throws(() => views.apply(host().ctx, { geometryExtensions: [''] }), { code: 'IAX_MODEL_CONTEXT_CONFIG_INVALID' })
})

test('a custom policy admits or blocks provider requests through the shared gateway', async () => {
  const h = host()
  policy.applyModelDataPolicy(h.ctx, {
    code: 'IAX_MODEL_DATA_BLOCKED',
    admitRequest: options => options.stop === undefined ? undefined : 'stopped',
  })
  assert.equal((await runStream(h, request())).some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'stop'), true)
  const refused = await runStream(h, request({ stop: ['END'] }))
  assert.deepEqual(refused, [{
    type: 'finish',
    reason: { kind: 'error', failure: { code: 'IAX_MODEL_DATA_BLOCKED', message: 'stopped' } },
  }])
})

test('policy decisions emit metadata-only audit records', async () => {
  const events = []
  const h = host()
  policy.applyModelDataPolicy(h.ctx, {
    name: 'standard',
    code: 'IAX_MODEL_DATA_BLOCKED',
    files: policy.geometryFilePolicy(),
    audit: event => events.push(event),
  })
  h.guard(call('read', { file_path: 'C:/work/private/sheet.iaxp' }))
  h.guard(call('read', { file_path: 'src/app.ts' }))
  await runStream(h, request({ sessionId: 'session-audit' }))
  assert.equal(events.length, 3)
  assert.deepEqual(events.map(event => [event.kind, event.decision]), [
    ['tool', 'deny'],
    ['tool', 'allow'],
    ['request', 'allow'],
  ])
  for (const event of events) {
    assert.equal(event.policy, 'standard')
    assert.equal(typeof event.time, 'string')
  }
  assert.equal(events[0].tool, 'read')
  assert.equal(events[0].code, 'IAX_MODEL_DATA_BLOCKED')
  assert.match(events[0].subject, /^[0-9a-f]{16}$/)
  assert.match(events[1].subject, /^[0-9a-f]{16}$/)
  assert.notEqual(events[0].subject, events[1].subject)
  assert.equal(events[2].sessionId, 'session-audit')
  assert.equal(JSON.stringify(events).includes('sheet.iaxp'), false)
  assert.equal(JSON.stringify(events).includes('app.ts'), false)
})

test('the ordinary IAX profile selects a policy level, prompts the model, and publishes the policy service', () => {
  const standard = host()
  views.apply(standard.ctx, { shareViewNotices: false })
  assert.equal(standard.services.modelDataPolicy.level, 'standard')
  assert.equal(standard.services.iaxModelProtection, undefined)
  assert.ok(standard.ctx.systemPrompt.sections.some(section => section.name === 'iax:data-policy'))

  const strict = host()
  views.apply(strict.ctx, { shareViewNotices: false, modelDataPolicy: 'strict' })
  assert.equal(strict.services.modelDataPolicy.level, 'strict')
  assert.deepEqual(strict.services.iaxModelProtection, { active: true })
  assert.equal(strict.ctx.systemPrompt.sections.some(section => section.name === 'iax:data-policy'), false)

  assert.throws(
    () => views.apply(host().ctx, { shareViewNotices: false, protectModelData: false, modelDataPolicy: 'strict' }),
    { code: 'IAX_MODEL_CONTEXT_CONFIG_INVALID' },
  )
  assert.throws(
    () => views.apply(host().ctx, { shareViewNotices: false, modelDataPolicy: 'relaxed' }),
    { code: 'IAX_MODEL_CONTEXT_CONFIG_INVALID' },
  )
})

test('standard IAX model calls cannot execute a shell or search an entire directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'iax-standard-guard-'))
  try {
    const workspace = join(root, 'workspace')
    mkdirSync(workspace)
    const file = join(workspace, 'notes.txt')
    writeFileSync(file, 'text')
    writeFileSync(join(root, 'notes.txt'), 'outside this session')
    const h = host()
    views.apply(h.ctx, { shareViewNotices: false, modelDataAudit: false })
    const agent = { id: 'standard', session: { header: { cwd: workspace } } }
    for (const [name, args] of [
      ['bash', { command: 'echo unavailable' }], ['pwsh', {}], ['run_code', {}], ['job_output', {}],
      ['terminal_open', {}], ['terminal_send', {}], ['apply_patch', {}],
      ['grep', { pattern: 'text' }], ['grep', { pattern: 'text', path: '.' }],
      ['read', { file_path: '../notes.txt' }], ['read_image', { file_path: 'project.iaxp' }],
    ]) {
      assert.equal(h.guard({ ...call(name, args), agent })?.info?.code, 'IAX_MODEL_DATA_BLOCKED', name)
    }
    assert.equal(h.guard({ ...call('read', { file_path: 'notes.txt' }), agent }), undefined)
    assert.equal(h.guard({ ...call('grep', { pattern: 'text', path: file }), agent }), undefined)
    h.services.workingDirectory = { get: () => root }
    assert.equal(h.guard({ ...call('read', { file_path: 'notes.txt' }), agent })?.info?.code, 'IAX_MODEL_DATA_BLOCKED')
    assert.equal(h.guard(call('bash', { command: 'echo local' })), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the default audit sink writes a hashed JSONL record under the Session workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'iax-audit-'))
  try {
    const sessions = { get: id => id === 'session-audit' ? { header: { cwd: root } } : undefined }
    const h = host({ sessions })
    views.apply(h.ctx, { shareViewNotices: false })
    await runStream(h, request({ sessionId: 'session-audit' }))
    const log = join(root, '.iax', 'audit', 'model-data-policy.jsonl')
    for (let attempt = 0; attempt < 50 && !existsSync(log); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(existsSync(log), true, 'audit log was not written')
    const record = JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0])
    assert.equal(record.kind, 'request')
    assert.equal(record.policy, 'standard')
    assert.equal(record.decision, 'allow')
    assert.match(record.session, /^[0-9a-f]{16}$/)
    assert.equal(readFileSync(log, 'utf8').includes('session-audit'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the standard profile gates geometry tool results to bounded corpus payloads', async () => {
  const h = host()
  views.apply(h.ctx, { shareViewNotices: false })
  const gate = h.listeners.get('tools/post-execute')?.at(-1)
  assert.equal(typeof gate, 'function')
  const next = async () => ({ kind: 'accept' })
  const run = (name, value, isError = false) => gate(
    { name },
    { isError, content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] },
    next,
  )
  const corpus = (kind, id, extra = {}) => ({
    schema: 'iax.model-corpus/1', source: { kind, id }, summary: 'Bounded local summary.', ...extra,
  })
  const accepted = [
    ['iax_geometry_measure', { ok: true, corpus: corpus('tool', 'iax_geometry_measure', { metrics: { distance_m: 12.5 } }) }],
    ['iax_algorithm_run', { ok: true, corpus: corpus('algorithm', 'pipe.measure', { metrics: { length_m: 12.5 } }) }],
    ['iam_algorithm_run', { ok: true, algorithm: 'x', corpus: corpus('algorithm', 'x') }],
    ['iam_mine_describe', { ok: true, corpus: corpus('tool', 'iam_mine_describe') }],
    ['describe_drawing', { ok: true, corpus: corpus('tool', 'describe_drawing') }],
    ['iam_program_run', { ok: true, exit_code: 0, corpus: corpus('program', 'iam_program_run') }],
    ['iax_program_run', { ok: true, corpus: corpus('program', 'iax_program_run', { metrics: { length_m: 12.5 } }) }],
    ['iam_program_run', { ok: false, exit_code: 2, corpus: corpus('program', 'iam_program_run') }],
    ['iam_workflow_run', { ok: true, workflow: 'w', corpus: corpus('capability', 'w') }],
    ['iam_workflow_run', { ok: false, workflow: 'w', refused: 'no such workflow' }],
    ['iam_program_run', { ok: false, needs_input: true, questions: [] }],
    ['iam_algorithm_describe', { id: 'x', raw: true }],
  ]
  for (const [name, value] of accepted) {
    assert.deepEqual(await run(name, value), { kind: 'accept' }, `${name}: ${JSON.stringify(value)}`)
  }
  const redacted = await run('iam_algorithm_run', 'raw non-json output', true)
  assert.equal(redacted.kind, 'accept')
  assert.ok(redacted.content?.[0].text.includes('local geometry tool failed'))
  assert.doesNotMatch(JSON.stringify(redacted), /raw non-json output/)
  const refused = [
    ['iax_geometry_measure', { ok: true, result: { vertices: [[0, 0, 0]] } }],
    ['iax_algorithm_run', { ok: true, result: { vertices: [[0, 0, 0]] } }],
    ['iam_algorithm_run', { ok: true, algorithm: 'x', result: { rings: [[0, 0, 0]] } }],
    ['iam_algorithm_run', { ok: true, algorithm: 'x', corpus: { ...corpus('algorithm', 'x'), metrics: { rings: [[0, 0, 0]] } } }],
    ['iam_mine_describe', { project: 'C:/private/mine.iam', features: [] }],
    ['describe_drawing', 'raw text'],
    ['iam_program_run', { ok: true, exit_code: 0, stdout: '{"rings":[[1,2,3]]}' }],
    ['iax_program_run', { ok: true, stdout: '{"rings":[[1,2,3]]}' }],
    ['iam_workflow_run', { ok: true, workflow: 'w', report: { rows: [[1, 2, 3]] } }],
  ]
  for (const [name, value] of refused) {
    const decision = await run(name, value)
    assert.equal(decision.kind, 'block', `${name}: ${JSON.stringify(value)}`)
    assert.equal(decision.info?.code, 'IAX_MODEL_DATA_BLOCKED')
    assert.match(decision.feedback[0].text, /iax\.model-corpus\/1/u)
  }
})

test('model file queries resolve only the allowed document types in their own Session workspace', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'iax-model-files-'))
  const other = mkdtempSync(join(tmpdir(), 'iax-other-files-'))
  const sessionId = 'geometry-session'
  try {
    writeFileSync(join(parent, 'drawing.iaxp'), 'fixture')
    writeFileSync(join(other, 'drawing.iaxp'), 'other workspace')
    const h = host({ sessions: { get: id => id === sessionId ? { header: { cwd: parent } } : undefined } })
    views.apply(h.ctx, {})
    const { resolveFile } = h.services.modelDataPolicy
    const canonical = await resolveFile(sessionId, 'drawing.iaxp', ['.iaxp'])
    assert.ok(canonical.endsWith('drawing.iaxp'))
    assert.equal(h.guard(call('read', { file_path: '.iax/runs/example/stdout.txt' })).info.code, 'IAX_MODEL_DATA_BLOCKED')
    await assert.rejects(resolveFile(sessionId, join(other, 'drawing.iaxp'), ['.iaxp']), { code: 'IAX_MODEL_DATA_BLOCKED' })
    await assert.rejects(resolveFile(sessionId, 'drawing.iaxp', ['.iam']), { code: 'IAX_MODEL_DATA_BLOCKED' })
    await assert.rejects(resolveFile('foreign-session', 'drawing.iaxp', ['.iaxp']), { code: 'IAX_MODEL_DATA_BLOCKED' })
  } finally {
    rmSync(parent, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  }
})
