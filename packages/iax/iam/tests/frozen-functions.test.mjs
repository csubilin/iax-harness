import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { cleanup, fakeSessions, fakeTools, loadClientModule, loadToolHost, mkdtemp } from './helpers.mjs'

after(cleanup)

const plugin = await loadToolHost('frozen-functions', ['store', 'tools'])
const { apply } = plugin.index
const { FUNCTION_LIST, FUNCTION_PUBLISH, FUNCTION_RUN } = plugin.tools
const { generateIcon, analyzeOffline, findWorkspaceDependencies } = plugin.store

/** Mount the plugin with the optional services a test supplies. */
function mount(config = {}, deps = {}) {
  const tools = fakeTools()
  const routes = []
  const ctx = {
    tools,
    effect: fn => fn(),
    inject: (names, fn) => {
      const scope = { effect: ctx.effect }
      for (const name of names) scope[name] = deps[name]
      return fn(scope)
    },
  }
  apply(ctx, config)
  return { tools, routes }
}

function exec(agent) {
  return { signal: new AbortController().signal, ...(agent === undefined ? {} : { agent }) }
}

async function call(tools, name, args = {}, agent) {
  const definition = tools.registered.get(name)
  assert.ok(definition, `${name} is not registered`)
  const value = await definition.execute(args, exec(agent))
  assert.ok(value !== null && typeof value === 'object', `${name} must return an object`)
  const blocks = definition.output.render(args, value)
  assert.ok(Array.isArray(blocks) && blocks.length > 0, `${name} rendered nothing`)
  return { value, text: blocks[0].text }
}

function sha256Text(text) {
  return createHash('sha256').update(text.replace(/\r\n?/g, '\n'), 'utf8').digest('hex')
}

function writeWorkflow(workspace, name, { manifest = {}, source } = {}) {
  const directory = join(workspace, '.iax', 'workflows', name)
  mkdirSync(directory, { recursive: true })
  const program = source ?? 'def run(**kwargs):\n    kwargs.pop("log", None)\n    return {"ok": True, "arguments": kwargs}\n'
  const full = {
    name,
    title: `Title ${name}`,
    answers: `Runs ${name}.`,
    version: '1.0.0',
    status: 'active',
    inputs: {
      required: [
        { name: 'input', kind: 'path', means: 'The input file.', refused_when: 'The file is missing.' },
        { name: 'mode', kind: 'enum', choices: ['fast', 'safe'], means: 'Processing mode.', refused_when: 'Not a choice.' },
      ],
      optional: [],
    },
    source_sha256: sha256Text(program),
    ...manifest,
  }
  writeFileSync(join(directory, 'manifest.json'), `${JSON.stringify(full, null, 2)}\n`)
  writeFileSync(join(directory, 'workflow.py'), program)
  return directory
}

function fixture() {
  const root = mkdtemp('iax-frozen-functions-')
  const workspace = join(root, 'workspace')
  const other = join(root, 'other-workspace')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(other, { recursive: true })
  const home = join(root, 'home')
  return { root, workspace, other, home, config: { publicRoot: join(home, 'iax', 'functions') } }
}

function hasPython() {
  const exe = process.env.IAM_BRIDGE_PYTHON || process.env.IAX_PYTHON
    || (process.platform === 'win32' ? 'python' : 'python3')
  const probe = spawnSync(exe, ['-c', 'pass'], { encoding: 'utf8' })
  return probe.status === 0
}

function callRoute(route, { method = 'GET', url = '/', body, peer = { principal: { kind: 'owner' } },
  contentType = 'application/json' } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = []
    if (body !== undefined) chunks.push(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'))
    const req = {
      method,
      url: `${route.path}${url}`,
      headers: { 'content-type': contentType },
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk
      },
    }
    const res = {
      statusCode: 0,
      headers: {},
      chunks: [],
      writeHead(status, extra) { this.statusCode = status; Object.assign(this.headers, extra ?? {}) },
      end(chunk) {
        if (chunk !== undefined) this.chunks.push(Buffer.from(chunk))
        const text = Buffer.concat(this.chunks).toString('utf8')
        let value
        try { value = JSON.parse(text) } catch (_notJson) { value = text }
        resolve({ status: this.statusCode, value })
      },
    }
    Promise.resolve(route.handler(req, res, peer)).catch(reject)
  })
}

test('publishing private generates an icon, metadata and a workspace-scoped copy', async () => {
  const { workspace, other, config } = fixture()
  writeWorkflow(workspace, 'orebody-model')
  const { tools } = mount(config, { workingDirectory: { ensure: async () => workspace } })
  const published = await call(tools, FUNCTION_PUBLISH, {
    name: 'orebody-model', scope: 'private', frozen_parameters: { mode: 'fast' },
  }, {})
  assert.equal(published.value.ok, true, published.text)
  assert.equal(published.value.id, 'private:orebody-model')
  const target = join(workspace, '.iax', 'functions', 'orebody-model')
  assert.equal(published.value.directory, target)
  for (const file of ['manifest.json', 'workflow.py', 'function.json', 'icon.svg']) {
    assert.ok(existsSync(join(target, file)), `${file} was not written`)
  }
  const metadata = JSON.parse(readFileSync(join(target, 'function.json'), 'utf8'))
  assert.equal(metadata.schema, 'iax.frozen-function/1')
  assert.equal(metadata.scope, 'private')
  assert.deepEqual(metadata.frozenParameters, { mode: 'fast' })
  assert.equal(metadata.offline.aiFree, true)
  assert.deepEqual(metadata.offline.defectsWithoutLlm, [])
  assert.match(readFileSync(join(target, 'icon.svg'), 'utf8'), /^<svg /)
  assert.match(published.text, /published private:orebody-model/)

  const listed = await call(tools, FUNCTION_LIST, { workspace })
  assert.equal(listed.value.functions.length, 1)
  const item = listed.value.functions[0]
  assert.equal(item.id, 'private:orebody-model')
  assert.equal(item.inputs.required.length, 2)
  assert.equal('iconSvg' in item, false, 'the model-facing list must not carry inline SVG')
  assert.equal(item.offline.aiFree, true)
  assert.match(listed.text, /fixed parameters: \{"mode":"fast"\}/)
  assert.match(listed.text, /required input \(path\): The input file\./)
  assert.ok(!listed.text.includes('<svg'), 'the model-facing text must not carry inline SVG')
  assert.equal(existsSync(join(workspace, '.iax', 'locks', 'workspace.lock')), false, 'publish must release its lock')
  assert.equal(listed.value.runtime.aiAvailable, false)
  assert.deepEqual(listed.value.runtime.unavailableCapabilities, ['skill'])

  // The other workspace sees neither the private function nor a public copy.
  const elsewhere = await call(tools, FUNCTION_LIST, { workspace: other })
  assert.equal(elsewhere.value.functions.length, 0)

  // Republishing without replace is refused; replace overwrites.
  const duplicate = await call(tools, FUNCTION_PUBLISH, { name: 'orebody-model', scope: 'private', workspace })
  assert.equal(duplicate.value.ok, false)
  assert.match(duplicate.value.refused, /already published/)
  const replaced = await call(tools, FUNCTION_PUBLISH, {
    name: 'orebody-model', scope: 'private', workspace, replace: true,
  })
  assert.equal(replaced.value.ok, true)
  assert.equal(replaced.value.replaced, true)
  assert.equal(replaced.value.offline.aiFree, true)

  const noScope = await call(tools, FUNCTION_PUBLISH, { name: 'orebody-model', workspace })
  assert.equal(noScope.value.ok, false)
  assert.equal(noScope.value.needs_selection, true)
  assert.deepEqual(noScope.value.options, ['private', 'public'])
  assert.match(noScope.text, /selection needed/)
  assert.match(noScope.text, /private, public/)

  const badName = await call(tools, FUNCTION_PUBLISH, { name: 'bad:name', scope: 'private', workspace })
  assert.equal(badName.value.ok, false)
  assert.match(badName.value.refused, /not a function name/)
})

test('publishing maps descriptive input kinds to the kinds the dialogs draw', async () => {
  const { workspace, config } = fixture()
  writeWorkflow(workspace, 'legacy-kinds', {
    manifest: {
      inputs: {
        required: [
          { name: 'input', kind: 'path (.iam)', means: 'Source file.', refused_when: 'Missing.' },
          { name: 'bodies', kind: 'list of {label,name,geometry_ids}', means: 'Body plan.', refused_when: 'Empty.' },
        ],
        optional: [
          { name: 'resolution_m', kind: 'positive number, metres', means: 'Grid resolution.' },
          { name: 'project_name', kind: 'string', means: 'Display name.' },
        ],
      },
    },
  })
  const { tools } = mount(config)
  const published = await call(tools, FUNCTION_PUBLISH, {
    name: 'legacy-kinds', scope: 'private', workspace, frozen_parameters: { resolution_m: 2 },
  })
  assert.equal(published.value.ok, true, published.text)
  const stored = JSON.parse(readFileSync(join(workspace, '.iax', 'functions', 'legacy-kinds', 'manifest.json'), 'utf8'))
  assert.deepEqual(stored.inputs.required.map(entry => entry.kind), ['path', 'text'])
  assert.deepEqual(stored.inputs.optional.map(entry => entry.kind), ['number', 'text'])
  const listed = await call(tools, FUNCTION_LIST, { workspace })
  const item = listed.value.functions.find(entry => entry.id === 'private:legacy-kinds')
  assert.deepEqual(item.inputs.required.map(entry => entry.kind), ['path', 'text'])
  assert.deepEqual(item.inputs.optional.map(entry => entry.kind), ['number', 'text'])
})

test('a workspace-dependent workflow cannot be published public', async () => {
  const { workspace, other, config } = fixture()
  writeWorkflow(workspace, 'local-only', {
    source: 'from pathlib import Path\n\ndef run(**kwargs):\n    return {"root": str(Path.cwd())}\n',
  })
  const { tools } = mount(config)
  const refused = await call(tools, FUNCTION_PUBLISH, { name: 'local-only', scope: 'public', workspace })
  assert.equal(refused.value.ok, false)
  assert.match(refused.value.refused, /depends on its workspace/)
  assert.ok(refused.value.reasons.some(reason => /current working directory/.test(reason)), refused.text)
  assert.ok(refused.value.evidence.some(item => item.source === 'workflow.py'))
  // The same workflow is still allowed as private.
  const privateCopy = await call(tools, FUNCTION_PUBLISH, { name: 'local-only', scope: 'private', workspace })
  assert.equal(privateCopy.value.ok, true, privateCopy.text)
  const elsewhere = await call(tools, FUNCTION_LIST, { workspace: other })
  assert.equal(elsewhere.value.functions.length, 0)
})

test('public functions publish into the shared store and appear in every workspace', async () => {
  const { workspace, other, config } = fixture()
  writeWorkflow(workspace, 'shared-demo')
  writeWorkflow(workspace, 'local-demo')
  const { tools } = mount(config)
  assert.equal((await call(tools, FUNCTION_PUBLISH, { name: 'shared-demo', scope: 'public', workspace })).value.ok, true)
  assert.equal((await call(tools, FUNCTION_PUBLISH, { name: 'local-demo', scope: 'private', workspace })).value.ok, true)

  const fromOther = await call(tools, FUNCTION_LIST, { workspace: other })
  assert.deepEqual(fromOther.value.functions.map(item => item.id), ['public:shared-demo'])
  const fromSource = await call(tools, FUNCTION_LIST, { workspace })
  assert.deepEqual(fromSource.value.functions.map(item => item.id).sort(), ['private:local-demo', 'public:shared-demo'])
  // Private sorts before public.
  assert.equal(fromSource.value.functions[0].id, 'private:local-demo')
})

test('offline analysis reports model and network dependencies without blocking publishing', async () => {
  const { workspace, config } = fixture()
  writeWorkflow(workspace, 'needs-model', {
    source: 'import openai\nimport requests\n\ndef run(**kwargs):\n    return {"ok": True}\n',
  })
  const { tools } = mount(config)
  const published = await call(tools, FUNCTION_PUBLISH, { name: 'needs-model', scope: 'private', workspace })
  assert.equal(published.value.ok, true, published.text)
  assert.equal(published.value.offline.aiFree, false)
  assert.equal(published.value.offline.offlineCapable, false)
  assert.ok(published.value.offline.defectsWithoutLlm.some(text => /without a model/i.test(text)), published.text)
  assert.ok(published.value.offline.defectsWithoutLlm.some(text => /network access/i.test(text)), published.text)
  assert.match(published.text, /defect without a model/)
})

test('fixed parameters come from defaults, single-choice enums and publish overrides', async () => {
  const { workspace, config } = fixture()
  writeWorkflow(workspace, 'with-defaults', {
    manifest: {
      inputs: {
        required: [
          {
            name: 'input', kind: 'path', means: 'The input file.', refused_when: 'Missing.',
          },
          {
            name: 'fmt', kind: 'enum', choices: ['a', 'b'], default: 'b',
            means: 'Output format.', refused_when: 'Not a choice.',
          },
          {
            name: 'unit', kind: 'enum', choices: ['m'],
            means: 'Unit.', refused_when: 'Not metres.',
          },
        ],
        optional: [],
      },
    },
  })
  const { tools } = mount(config)
  const published = await call(tools, FUNCTION_PUBLISH, { name: 'with-defaults', scope: 'private', workspace })
  assert.equal(published.value.ok, true, published.text)
  assert.deepEqual(published.value.frozenParameters, { fmt: 'b', unit: 'm' })
  assert.deepEqual(published.value.offline.manualInputs, ['input'])

  const invalid = await call(tools, FUNCTION_PUBLISH, {
    name: 'with-defaults', scope: 'private', workspace, frozen_parameters: { fmt: 'z' }, replace: true,
  })
  assert.equal(invalid.value.ok, false)
  assert.match(invalid.text, /not one of the choices/)
  const unknown = await call(tools, FUNCTION_PUBLISH, {
    name: 'with-defaults', scope: 'private', workspace, frozen_parameters: { nope: 1 }, replace: true,
  })
  assert.equal(unknown.value.ok, false)
  assert.match(unknown.text, /not a declared input/)
})

test('invoking without required inputs answers needs_input with manifest questions', async () => {
  const { workspace, config } = fixture()
  writeWorkflow(workspace, 'ask-me')
  const { tools } = mount(config)
  assert.equal((await call(tools, FUNCTION_PUBLISH, {
    name: 'ask-me', scope: 'private', workspace, frozen_parameters: { mode: 'safe' },
  })).value.ok, true)

  const answer = await call(tools, FUNCTION_RUN, { function: 'ask-me', arguments: {} , workspace })
  assert.equal(answer.value.ok, false)
  assert.equal(answer.value.needs_input, true)
  assert.deepEqual(answer.value.missing, ['input'])
  assert.equal(answer.value.questions.length, 1)
  assert.equal(answer.value.questions[0].parameter, 'input')
  assert.equal(answer.value.questions[0].kind, 'path')
  assert.equal(answer.value.questions[0].means, 'The input file.')
  assert.match(answer.text, /needs_input/)

  const wrong = await call(tools, FUNCTION_RUN, {
    function: 'ask-me', arguments: { input: 'x', extra: 1 }, workspace,
  })
  assert.equal(wrong.value.ok, false)
  assert.ok(wrong.value.findings.some(item => /unknown input/.test(item.message)), wrong.text)
})

test('children run through the bridge without a model and merge fixed parameters', {
  skip: hasPython() ? false : 'no Python interpreter is available',
}, async () => {
  const { workspace, config } = fixture()
  writeWorkflow(workspace, 'run-demo')
  const { tools } = mount({ ...config, allowUnsafeExecution: true, workspace })
  const published = await call(tools, FUNCTION_PUBLISH, {
    name: 'run-demo', scope: 'private', workspace, frozen_parameters: { mode: 'safe' },
  })
  assert.equal(published.value.ok, true, published.text)

  const result = await call(tools, FUNCTION_RUN, {
    function: 'private:run-demo', arguments: { input: 'data.txt' },
  })
  assert.equal(result.value.ok, true, result.text)
  assert.equal(result.value.function, 'private:run-demo')
  assert.equal(result.value.title, 'Title run-demo')
  assert.equal(result.value.report.ok, true)
  assert.deepEqual(result.value.report.arguments, { mode: 'safe', input: 'data.txt' })

  writeWorkflow(workspace, 'refuser', {
    source: 'class WorkflowError(RuntimeError):\n    pass\n\ndef run(**kwargs):\n    raise WorkflowError("bad input")\n',
  })
  assert.equal((await call(tools, FUNCTION_PUBLISH, { name: 'refuser', scope: 'private', workspace })).value.ok, true)
  const refused = await call(tools, FUNCTION_RUN, {
    function: 'refuser', arguments: { input: 'x', mode: 'fast' }, workspace,
  })
  assert.equal(refused.value.ok, false)
  assert.match(String(refused.value.refused), /bad input/)
})

test('a completed run lists the output files its report names', {
  skip: hasPython() ? false : 'no Python interpreter is available',
}, async () => {
  const { workspace, config } = fixture()
  const program = [
    'from pathlib import Path',
    'def run(out, log=None):',
    '    path = Path(out)',
    '    path.parent.mkdir(parents=True, exist_ok=True)',
    '    path.write_text("done", encoding="utf-8")',
    '    result = path.with_name("result.json")',
    '    result.write_text("{}", encoding="utf-8")',
    '    return {"run": {"result_path": str(result)},',
    '            "artifacts": [{"role": "report", "path": "out/report.txt"}],',
    '            "out": str(path)}',
  ].join('\n')
  writeWorkflow(workspace, 'with-files', {
    manifest: {
      source_sha256: sha256Text(program),
      inputs: {
        required: [{ name: 'out', kind: 'path', means: 'Output file.', refused_when: 'Missing.' }],
        optional: [],
      },
    },
    source: program,
  })
  const target = join(workspace, 'out', 'report.txt')
  const resultPath = join(workspace, 'out', 'result.json')
  const { tools } = mount({ ...config, allowUnsafeExecution: true, workspace })
  const published = await call(tools, FUNCTION_PUBLISH, { name: 'with-files', scope: 'private', workspace })
  assert.equal(published.value.ok, true, published.text)
  const result = await call(tools, FUNCTION_RUN, {
    function: 'private:with-files', arguments: { out: target },
  })
  assert.equal(result.value.ok, true, result.text)
  assert.deepEqual(result.value.files.map(file => [file.path, file.relative, file.role]), [
    [resultPath, 'out/result.json', 'result'],
    [target, 'out/report.txt', 'report'],
  ])
})

test('a completed run lists arbitrary report outputs and ignores pre-existing inputs', {
  skip: hasPython() ? false : 'no Python interpreter is available',
}, async () => {
  const { workspace, config } = fixture()
  const data = join(workspace, 'data')
  mkdirSync(data, { recursive: true })
  const source = join(data, 'contour.iam')
  const model = join(data, 'model.iam')
  const notes = join(data, 'notes.txt')
  writeFileSync(source, 'input', 'utf8')
  const earlier = new Date(Date.now() - 60_000)
  utimesSync(source, earlier, earlier)
  const program = [
    'from pathlib import Path',
    'def run(source, out, log=None):',
    '    model = Path(out)',
    '    model.parent.mkdir(parents=True, exist_ok=True)',
    '    model.write_text("model", encoding="utf-8")',
    '    notes = model.with_name("notes.txt")',
    '    notes.write_text("notes", encoding="utf-8")',
    '    return {"output_path": str(model), "contour_path": source, "notes": str(notes)}',
  ].join('\n')
  writeWorkflow(workspace, 'report-outputs', {
    manifest: {
      source_sha256: sha256Text(program),
      inputs: {
        required: [
          { name: 'source', kind: 'path', means: 'Source file.', refused_when: 'Missing.' },
          { name: 'out', kind: 'path', means: 'Output file.', refused_when: 'Missing.' },
        ],
        optional: [],
      },
    },
    source: program,
  })
  const { tools } = mount({ ...config, allowUnsafeExecution: true, workspace })
  const published = await call(tools, FUNCTION_PUBLISH, { name: 'report-outputs', scope: 'private', workspace })
  assert.equal(published.value.ok, true, published.text)
  const result = await call(tools, FUNCTION_RUN, {
    function: 'private:report-outputs', arguments: { source, out: model },
  })
  assert.equal(result.value.ok, true, result.text)
  assert.deepEqual(result.value.files.map(file => [file.path, file.relative, 'role' in file]), [
    [model, 'data/model.iam', false],
    [notes, 'data/notes.txt', false],
  ])
})

test('the HTTP routes list by session workspace and run with owner access only', {
  skip: hasPython() ? false : 'no Python interpreter is available',
}, async () => {
  const { workspace, other, home, config } = fixture()
  writeWorkflow(workspace, 'route-demo')
  const sessions = fakeSessions({ s1: workspace, s2: other })
  let route
  const { tools } = mount({ ...config, allowUnsafeExecution: true }, {
    sessions,
    sessionPersistence: {
      stat: async id => id === 'cold' ? { header: { cwd: workspace } }
        : id === 'moved' ? { header: { cwd: other } } : undefined,
    },
    sessionProjections: {
      getProjectionsFromCache: header => header.cwd === other ? { values: { workingDirectory: workspace } } : undefined,
    },
    profileContext: { home },
    webServer: { register: registered => { route = registered; return () => {} } },
  })
  assert.ok(route, 'the webServer route was not registered')
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/iax-functions')
  assert.equal(route.auth, 'required')

  assert.equal((await call(tools, FUNCTION_PUBLISH, { name: 'route-demo', scope: 'private', workspace })).value.ok, true)

  const listed = await callRoute(route, { url: '/list?sessionId=s1' })
  assert.equal(listed.status, 200)
  assert.equal(listed.value.functions.length, 1)
  assert.equal(listed.value.functions[0].id, 'private:route-demo')
  assert.match(listed.value.functions[0].iconSvg, /^<svg /)
  const runtime = await callRoute(route, { url: '/runtime?sessionId=s1' })
  assert.equal(runtime.value.aiAvailable, false)
  assert.ok(runtime.value.unavailableCapabilities.includes('skill'))

  const otherList = await callRoute(route, { url: '/list?sessionId=s2' })
  assert.equal(otherList.value.functions.length, 0)

  const coldList = await callRoute(route, { url: '/list?sessionId=cold' })
  assert.equal(coldList.status, 200)
  assert.deepEqual(coldList.value.functions.map(item => item.id), ['private:route-demo'])
  const movedList = await callRoute(route, { url: '/list?sessionId=moved' })
  assert.equal(movedList.status, 200)
  assert.deepEqual(movedList.value.functions.map(item => item.id), ['private:route-demo'])
  const coldRun = await callRoute(route, {
    method: 'POST', url: '/run',
    body: { sessionId: 'cold', id: 'private:route-demo', arguments: { input: 'a.txt', mode: 'fast' } },
  })
  assert.equal(coldRun.status, 200, JSON.stringify(coldRun.value))
  assert.equal(coldRun.value.ok, true)

  const forbidden = await callRoute(route, { url: '/list?sessionId=s1', peer: { principal: { kind: 'guest' } } })
  assert.equal(forbidden.status, 403)

  const ran = await callRoute(route, {
    method: 'POST', url: '/run',
    body: { sessionId: 's1', id: 'private:route-demo', arguments: { input: 'a.txt', mode: 'fast' } },
  })
  assert.equal(ran.status, 200, JSON.stringify(ran.value))
  assert.equal(ran.value.ok, true)
  assert.equal(ran.value.title, 'Title route-demo')
  assert.equal(ran.value.report.arguments.input, 'a.txt')
  assert.deepEqual(ran.value.files, [])

  const missing = await callRoute(route, {
    method: 'POST', url: '/run', body: { sessionId: 's1', id: 'private:route-demo', arguments: {} },
  })
  assert.equal(missing.status, 200)
  assert.equal(missing.value.needs_input, true)

  const badSession = await callRoute(route, {
    method: 'POST', url: '/run', body: { sessionId: 'nope', id: 'private:route-demo' },
  })
  assert.equal(badSession.status, 404)

  const local = await callRoute(route, { url: '/workflows?sessionId=s1' })
  assert.deepEqual(local.value.workflows.map(item => item.name), ['route-demo'])
  const preview = await callRoute(route, { method: 'POST', url: '/publish',
    body: { sessionId: 's1', name: 'route-demo', scope: 'public', preview: true } })
  assert.equal(preview.value.publicEligible, true)
  assert.equal((await callRoute(route, { url: '/list' })).value.functions.length, 0)
  const publication = await callRoute(route, { method: 'POST', url: '/publish',
    body: { sessionId: 's1', name: 'route-demo', scope: 'public' } })
  assert.equal(publication.value.ok, true)
  assert.deepEqual((await callRoute(route, { url: '/list' })).value.functions.map(item => item.id), ['public:route-demo'])
  const standalone = await callRoute(route, { method: 'POST', url: '/run',
    body: { id: 'public:route-demo', arguments: { input: 'sample.txt', mode: 'fast' } } })
  assert.equal(standalone.value.ok, true)
  assert.ok(existsSync(standalone.value.workspace))
  const wrongContent = await callRoute(route, { method: 'POST', url: '/run', contentType: 'text/plain',
    body: { id: 'public:route-demo' } })
  assert.equal(wrongContent.status, 415)
})

test('the delete route removes only the named published copy with owner access', async () => {
  const { workspace, other, home, config } = fixture()
  writeWorkflow(workspace, 'delete-demo')
  const sessions = fakeSessions({ s1: workspace, s2: other })
  let route
  const { tools } = mount(config, {
    sessions,
    profileContext: { home },
    webServer: { register: registered => { route = registered; return () => {} } },
  })
  assert.ok(route, 'the webServer route was not registered')
  assert.equal((await call(tools, FUNCTION_PUBLISH, { name: 'delete-demo', scope: 'private', workspace })).value.ok, true)
  assert.equal((await call(tools, FUNCTION_PUBLISH, { name: 'delete-demo', scope: 'public', workspace })).value.ok, true)
  const privateDirectory = join(workspace, '.iax', 'functions', 'delete-demo')
  const publicDirectory = join(config.publicRoot, 'delete-demo')
  const forbidden = await callRoute(route, {
    method: 'POST', url: '/delete', body: { sessionId: 's1', id: 'private:delete-demo' },
    peer: { principal: { kind: 'guest' } },
  })
  assert.equal(forbidden.status, 403)
  const wrongWorkspace = await callRoute(route, {
    method: 'POST', url: '/delete', body: { sessionId: 's2', id: 'private:delete-demo' },
  })
  assert.equal(wrongWorkspace.value.ok, false)
  assert.ok(existsSync(privateDirectory))
  const privateDelete = await callRoute(route, {
    method: 'POST', url: '/delete', body: { sessionId: 's1', id: 'private:delete-demo' },
  })
  assert.equal(privateDelete.status, 200, JSON.stringify(privateDelete.value))
  assert.equal(privateDelete.value.ok, true)
  assert.equal(existsSync(privateDirectory), false)
  assert.ok(existsSync(publicDirectory))
  const publicDelete = await callRoute(route, {
    method: 'POST', url: '/delete', body: { id: 'public:delete-demo' },
  })
  assert.equal(publicDelete.value.ok, true)
  assert.equal(existsSync(publicDirectory), false)
  assert.deepEqual((await callRoute(route, { url: '/list?sessionId=s1' })).value.functions, [])
})

test('a configured model marks the runtime as AI-capable', async () => {
  const { workspace, config } = fixture()
  const { tools } = mount(config, {
    modelController: { catalog: async () => ({ default: { provider: 'demo-provider', model: 'demo-model' },
      groups: [{ id: 'demo-provider', models: [{ id: 'demo-model' }] }] }) },
    agents: { get: () => ({ model: { current: () => ({ provider: 'demo-provider', model: 'unavailable' }) } }) },
  })
  const listed = await call(tools, FUNCTION_LIST, { workspace })
  assert.equal(listed.value.runtime.aiAvailable, true)
  assert.equal(listed.value.runtime.mode, 'ai')
  assert.deepEqual(listed.value.runtime.unavailableCapabilities, [])
  const unavailable = await call(tools, FUNCTION_LIST, { workspace }, { id: 's1' })
  assert.equal(unavailable.value.runtime.aiAvailable, false)
})

test('preview checks copied helper files and fixed paths before sharing', async () => {
  const { workspace, config } = fixture()
  const directory = writeWorkflow(workspace, 'with-helper')
  writeFileSync(join(directory, 'helper.py'), 'import requests\n\npath = ".iax/resources/table.json"\n')
  const { tools } = mount(config)
  const args = { name: 'with-helper', workspace, frozen_parameters: { input: 'project-data.csv' } }
  const preview = await call(tools, FUNCTION_PUBLISH, { ...args, preview: true })
  assert.equal(preview.value.publicEligible, false)
  assert.match(preview.text, /helper.py:3/)
  assert.match(preview.text, /fixed path input "input"/)
  assert.match(preview.text, /helper.py:1.*without network/)
  assert.equal(existsSync(config.publicRoot), false)
  const refused = await call(tools, FUNCTION_PUBLISH, { ...args, scope: 'public' })
  assert.equal(refused.value.ok, false)
})

test('a held workspace lock refuses publishing instead of racing', async () => {
  const { workspace, config } = fixture()
  writeWorkflow(workspace, 'locked')
  const lock = join(workspace, '.iax', 'locks', 'workspace.lock')
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, purpose: 'test', started: Date.now() / 1000 }))
  const { tools } = mount({ ...config, lockTimeoutMs: 150 })
  const refused = await call(tools, FUNCTION_PUBLISH, { name: 'locked', scope: 'private', workspace })
  assert.equal(refused.value.ok, false)
  assert.match(refused.value.refused, /another capability operation is running/)
})

test('a private entry shadows a public one even when it is unreadable', async () => {
  const { workspace, config } = fixture()
  writeWorkflow(workspace, 'shadow')
  const { tools } = mount(config)
  assert.equal((await call(tools, FUNCTION_PUBLISH, { name: 'shadow', scope: 'public', workspace })).value.ok, true)
  const privateDirectory = join(workspace, '.iax', 'functions', 'shadow')
  mkdirSync(privateDirectory, { recursive: true })
  writeFileSync(join(privateDirectory, 'function.json'), '{ not json')
  writeFileSync(join(privateDirectory, 'manifest.json'), '{}')
  const refused = await call(tools, FUNCTION_RUN, {
    function: 'shadow', arguments: { input: 'a.txt', mode: 'fast' }, workspace,
  })
  assert.equal(refused.value.ok, false)
  assert.match(refused.value.refused, /unreadable/)
})

test('a required list input refuses an empty selection', async () => {
  const { workspace, config } = fixture()
  writeWorkflow(workspace, 'list-input', {
    manifest: {
      inputs: {
        required: [
          {
            name: 'steps', kind: 'list', choices: ['read', 'compute'],
            means: 'Steps to run.', refused_when: 'Empty selection.',
          },
        ],
        optional: [],
      },
    },
  })
  const { tools } = mount(config)
  assert.equal((await call(tools, FUNCTION_PUBLISH, { name: 'list-input', scope: 'private', workspace })).value.ok, true)
  const refused = await call(tools, FUNCTION_RUN, {
    function: 'list-input', arguments: { steps: [] }, workspace,
  })
  assert.equal(refused.value.ok, false)
  assert.match(refused.text, /must not be empty/)
})

test('the suggest route infers defaults from session context with the configured model', async () => {
  const { workspace, home, config } = fixture()
  writeWorkflow(workspace, 'suggest-demo')
  const sessions = fakeSessions({ s1: workspace })
  sessions.store.get('s1').deriveMessages = () => [
    { role: 'user', content: [{ type: 'text', text: 'Use input data.txt and mode fast.' }] },
  ]
  const requests = []
  const llm = {
    async *stream(options) {
      requests.push(options)
      yield { type: 'text-delta', text: '{"input":"data.txt","mode":"fast","unknown":"ignored"}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  let route
  const { tools } = mount({ ...config, allowUnsafeExecution: true }, {
    sessions,
    profileContext: { home },
    webServer: { register: registered => { route = registered; return () => {} } },
    llm,
    modelController: { catalog: async () => ({
      default: { provider: 'demo-provider', model: 'demo-model' },
      groups: [{ id: 'demo-provider', models: [{ id: 'demo-model' }] }],
    }) },
    agents: { get: id => id === 's1'
      ? { model: { current: () => ({ provider: 'demo-provider', model: 'demo-model' }) } }
      : undefined },
  })
  assert.ok(route, 'the webServer route was not registered')
  assert.equal((await call(tools, FUNCTION_PUBLISH, { name: 'suggest-demo', scope: 'private', workspace })).value.ok, true)

  const suggested = await callRoute(route, {
    method: 'POST', url: '/suggest',
    body: { sessionId: 's1', id: 'private:suggest-demo', draft: 'output somewhere.iam' },
  })
  assert.equal(suggested.status, 200, JSON.stringify(suggested.value))
  assert.deepEqual(suggested.value.values, { input: 'data.txt', mode: 'fast' })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].purpose, 'iax-frozen-function-suggest')
  assert.equal(requests[0].sessionId, 's1')
  const prompt = requests[0].messages[0].content[0].text
  assert.match(prompt, /Use input data\.txt and mode fast\./)
  assert.match(prompt, /output somewhere\.iam/)
  assert.match(prompt, /"name":"input"/)

  const invalid = await callRoute(route, {
    method: 'POST', url: '/suggest', body: { sessionId: 's1', id: 'private:suggest-demo', draft: 3 },
  })
  assert.equal(invalid.status, 400)
})

test('the icon is deterministic and the client form helpers convert field values', async () => {
  const first = generateIcon('矿体模型 Orebody', 'orebody-model')
  const second = generateIcon('矿体模型 Orebody', 'orebody-model')
  assert.equal(first, second)
  assert.match(first, /^<svg /)
  assert.match(first, /矿/)
  assert.notEqual(first, generateIcon('Other', 'other'))

  const format = await loadClientModule('frozen-functions', 'client/format.ts')
  const item = {
    id: 'private:demo',
    name: 'demo',
    scope: 'private',
    title: 'Demo',
    answers: 'Runs demo.',
    iconSvg: '<svg/>',
    inputs: {
      required: [
        { name: 'input', kind: 'path', means: 'file', required: true },
        { name: 'mode', kind: 'enum', choices: ['fast', 'safe'], required: true },
        { name: 'count', kind: 'number', means: 'n', required: true },
      ],
      optional: [
        { name: 'steps', kind: 'list', choices: ['read', 'compute'], required: false },
        { name: 'dry', kind: 'boolean', required: false },
      ],
    },
    frozenParameters: { mode: 'safe' },
  }
  const initial = format.initialValues(item)
  assert.equal(initial.mode, 'safe')
  assert.equal(initial.input, '')
  assert.equal(initial.steps, '')
  const withSuggested = format.initialValues({
    ...item,
    frozenParameters: {},
    inputs: {
      required: [
        { ...item.inputs.required[0], suggested: '/workspace/data.iam' },
        { name: 'confirm', kind: 'boolean', required: true },
      ],
      optional: [item.inputs.optional[1]],
    },
  })
  assert.equal(withSuggested.input, '/workspace/data.iam')
  assert.equal(withSuggested.confirm, 'false')
  assert.equal(withSuggested.dry, '')
  const built = format.buildArguments(item.inputs, {
    input: 'data.txt', mode: 'safe', count: '3', steps: 'read, compute', dry: 'true',
  })
  assert.deepEqual(built.issues, [])
  assert.deepEqual(built.arguments, {
    input: 'data.txt', mode: 'safe', count: 3, steps: ['read', 'compute'], dry: true,
  })
  const empty = format.buildArguments(item.inputs, { count: 'abc', mode: 'nope', steps: 'read' })
  assert.deepEqual(empty.issues.map(issue => `${issue.name}:${issue.reason}`).sort(), [
    'count:number', 'input:required', 'mode:choice',
  ])
  const emptyList = format.buildArguments({ required: [{ name: 'steps', kind: 'list', required: true }], optional: [] }, { steps: ',' })
  assert.deepEqual(emptyList.issues, [{ name: 'steps', reason: 'list' }])
  assert.equal(format.columnsFor(4), 1)
  assert.equal(format.columnsFor(5), 2)
  assert.equal(format.columnsFor(9), 2)
  assert.equal(format.columnsFor(10), 3)
  assert.equal(format.pathPickerKind({ name: 'contour_path', means: '按断面整理的轮廓线项目（.iam/.iamh）' }), 'file')
  assert.equal(format.pathPickerKind({ name: 'output_path', means: '输出模型 .iam 的路径' }), 'file')
  assert.equal(format.pathPickerKind({ name: 'source', means: '源文件路径。目录导入时填目录路径，并选择格式和目录模式。' }), 'file')
  assert.equal(format.pathPickerKind({ name: 'workspace', means: '工程根目录，需包含 data/模型.iam。' }), 'directory')
  assert.equal(format.pathPickerKind({ name: 'output_dir', means: '报告输出目录；输出固定为报告.docx 与 .pdf。' }), 'directory')
  assert.equal(format.pathPickerKind({ name: 'source', means: '要扫描的源目录。' }), 'directory')
})

test('client dictionaries are complete in both languages', async () => {
  const locales = await loadClientModule('frozen-functions', 'client/locales.ts')
  assert.deepEqual(Object.keys(locales.en).sort(), Object.keys(locales.zh).sort())
  assert.ok(locales.zh.offlineNotice.includes('SKILL'))
})

test('workspace dependency and offline scans expose the evidence they used', () => {
  const manifest = { specs: { report: { default: '.iax/specs/a.report.json' } } }
  const deps = findWorkspaceDependencies(manifest, JSON.stringify(manifest), 'x = "/home/user/data.csv"\n', 'workflow.py')
  assert.ok(deps.reasons.some(reason => /specs\.report/.test(reason)))
  assert.ok(deps.reasons.some(reason => /absolute POSIX path/.test(reason)))
  const offline = analyzeOffline(
    { ai_dependencies: ['summary uses a model'] }, '{}', 'def run(**kwargs):\n    return {}\n', 'workflow.py',
    { required: [{ name: 'input', kind: 'path', means: '', required: true }], optional: [] },
    {},
  )
  assert.equal(offline.aiFree, false)
  assert.ok(offline.defectsWithoutLlm.some(text => /summary uses a model/.test(text)))
  assert.deepEqual(offline.manualInputs, ['input'])
})
