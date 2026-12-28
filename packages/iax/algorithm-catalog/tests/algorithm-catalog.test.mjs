import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'

import { apply, catalogToolNames, catalogTools, createAlgorithmSession, inject, runCatalogAlgorithm, sharedCatalogProvider, readPythonCatalog } from '../lib/index.js'

const signal = new AbortController().signal

const entries = [
  {
    id: 'iac.earthwork',
    operation: 'earthwork',
    call_kind: 'direct',
    python_direct: 'iac_algorithms.direct.iac__earthwork',
    title: 'Earthwork',
    summary: 'Calculate cut and fill volumes.',
    route: '土方 挖填方',
  },
  {
    id: 'iac.survey.check',
    operation: 'check_survey_point',
    title: 'Survey check',
    summary: 'Check a survey point against the project.',
    route: '测点 验收',
  },
]

const schemas = new Map([
  ['earthwork', {
    arguments: { type: 'object', properties: { group_id: { type: 'string' } } },
    result: { type: 'object', properties: { cut_m3: { type: 'number' } } },
  }],
])

function domain(overrides = {}) {
  const calls = []
  return {
    calls,
    prefix: 'iac',
    async list() { return { entries, catalogVersion: 1, algorithmVersion: 1, abiVersion: 1 } },
    schemas(entry) { return schemas.get(entry.operation) },
    async run(id, args) { calls.push({ id, args }); return { ran: id, args } },
    ...overrides,
  }
}

function byName(definitions, name) {
  const found = definitions.find(candidate => candidate.name === name)
  assert.ok(found, `${name} is registered`)
  return found
}

test('the catalog names its tools from the prefix', () => {
  assert.deepEqual(catalogToolNames('iac'), {
    search: 'iac_algorithm_search',
    describe: 'iac_algorithm_describe',
    run: 'iac_algorithm_run',
    handle: 'iac_algorithm_handle',
  })
})

test('search requires every word and ranks id hits first', async () => {
  const catalog = catalogTools(domain())
  const search = byName(catalog, 'iac_algorithm_search')

  const all = await search.execute({}, { signal })
  assert.deepEqual(all.entries.map(entry => entry.id), ['iac.earthwork', 'iac.survey.check'])
  assert.equal(all.entries[0].brief, 'Calculate cut and fill volumes.')
  assert.equal(all.entries[0].operation, 'earthwork')
  assert.equal(all.entries[0].route, '土方 挖填方')
  assert.equal(all.entries[0].call_kind, 'direct')
  assert.equal(all.entries[0].python_direct, 'iac_algorithms.direct.iac__earthwork')
  assert.equal(all.entries[0].execution, 'iac_algorithm_run')
  assert.equal(all.entries[1].call_kind, null)
  assert.equal(all.entries[1].python_direct, null)

  const volumes = await search.execute({ query: 'cut volumes' }, { signal })
  assert.deepEqual(volumes.entries.map(entry => entry.id), ['iac.earthwork'])

  const route = await search.execute({ query: '测点' }, { signal })
  assert.deepEqual(route.entries.map(entry => entry.id), ['iac.survey.check'])

  const byOperation = await search.execute({ operation: 'check_survey_point' }, { signal })
  assert.deepEqual(byOperation.entries.map(entry => entry.id), ['iac.survey.check'])

  const none = await search.execute({ query: 'earthwork missing' }, { signal })
  assert.equal(none.total, 0)
  assert.deepEqual(none.entries, [])
})

test('describe returns the native entry and the fixed operation schemas', async () => {
  const catalog = catalogTools(domain())
  const describe = byName(catalog, 'iac_algorithm_describe')
  const value = await describe.execute({ id: 'iac.earthwork' }, { signal })
  assert.equal(value.id, 'iac.earthwork')
  assert.equal(value.operation, 'earthwork')
  assert.equal(value.summary, 'Calculate cut and fill volumes.')
  assert.equal(value.catalog_version, 1)
  assert.equal(value.algorithm_version, 1)
  assert.equal(value.abi_version, 1)
  assert.deepEqual(value.arguments, schemas.get('earthwork').arguments)
  assert.deepEqual(value.result, schemas.get('earthwork').result)

  const unknown = await describe.execute({ id: 'nope' }, { signal })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.algorithm, 'nope')
  assert.match(unknown.refused, /Unknown algorithm id "nope"/u)
  assert.match(unknown.refused, /iac_algorithm_search/u)

  const typo = await describe.execute({ id: 'iac.earthwrk' }, { signal })
  assert.match(typo.refused, /Nearest: .*iac\.earthwork/u)
})

test('run passes the id and operation arguments to the domain', async () => {
  const fake = domain()
  const catalog = catalogTools(fake)
  const run = byName(catalog, 'iac_algorithm_run')
  assert.deepEqual(await run.execute({ id: 'iac.earthwork', arguments: { group_id: 'g' } }, { signal }), {
    ran: 'iac.earthwork',
    args: { group_id: 'g' },
  })
  assert.deepEqual(fake.calls, [{ id: 'iac.earthwork', args: { group_id: 'g' } }])
})

test('the handle tool delegates open, close and document', async () => {
  const calls = []
  const catalog = catalogTools(domain({
    handle: async (action, payload) => {
      calls.push({ action, payload })
      return { action, ...payload }
    },
  }))
  const handle = byName(catalog, 'iac_algorithm_handle')
  assert.deepEqual(await handle.execute({ action: 'open', path: 'road.iac' }, { signal }),
    { action: 'open', path: 'road.iac' })
  assert.deepEqual(await handle.execute({ action: 'open', document: { id: 'p' } }, { signal }),
    { action: 'open', document: { id: 'p' } })
  assert.deepEqual(await handle.execute({ action: 'close', handle: '1' }, { signal }),
    { action: 'close', handle: '1' })
  assert.deepEqual(await handle.execute({ action: 'document', handle: '1' }, { signal }),
    { action: 'document', handle: '1' })
  assert.deepEqual(calls.map(call => call.action), ['open', 'open', 'close', 'document'])
  await assert.rejects(handle.execute({ action: 'open' }, { signal }), /exactly one/u)
  await assert.rejects(handle.execute({ action: 'open', path: 'a', document: {} }, { signal }), /exactly one/u)
  await assert.rejects(handle.execute({ action: 'close' }, { signal }), /needs a handle/u)
  await assert.rejects(handle.execute({ action: 'nope' }, { signal }), /Unknown handle action/u)
})

test('a domain without handles registers three tools', () => {
  assert.deepEqual(catalogTools(domain()).map(tool => tool.name),
    ['iac_algorithm_search', 'iac_algorithm_describe', 'iac_algorithm_run'])
})

test('an agent can open and close a handle without reading its document', async () => {
  const actions = []
  const tools = catalogTools(domain({
    handle: async (action) => { actions.push(action); return {} },
  }))
  const handle = byName(tools, 'iac_algorithm_handle')
  const exec = { signal, agent: {} }
  await handle.execute({ action: 'open', path: 'road.iac' }, exec)
  await assert.rejects(handle.execute({ action: 'document', handle: '1' }, exec), {
    name: 'HarnessError', code: 'IAX_MODEL_DATA_BLOCKED',
  })
  await handle.execute({ action: 'close', handle: '1' }, exec)
  assert.deepEqual(actions, ['open', 'close'])
})

test('analysis discovery dispatches by engineering type and stops using an unloaded provider', async () => {
  const root = mkdtempSync(join(tmpdir(), 'iax-analysis-dispatch-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  for (const name of ['mine.iam', 'civil.iach', 'building.iaa']) writeFileSync(join(workspace, name), '')
  const ctx = new Context()
  const tools = new Map()
  ctx.provide('tools', { guard: () => () => {}, register(tool) {
    tools.set(tool.name, tool)
    return () => tools.delete(tool.name)
  } })
  const router = ctx.plugin({ inject, apply })
  await router
  try {
    const calls = []
    const mount = domain => ctx.plugin({
      inject: ['iaxAlgorithms'],
      apply(scope) {
        scope.effect(() => scope.iaxAlgorithms.register(domain, {
          search: async args => { calls.push([domain, 'search', args]); return { entries: [] } },
          describe: async args => { calls.push([domain, 'describe', args]); return { entry: { id: args.id } } },
          run: async args => { calls.push([domain, 'run', args]); return { ok: true, corpus: { metrics: {} } } },
          measure: async (project, measurement, exec) => {
            calls.push([domain, 'measure', project, measurement.kind, exec.signal])
            return { ok: true, corpus: { metrics: { cut_m3: 1, fill_m3: 0, common_m2: 1 } } }
          },
        }))
      },
    })
    const iam = mount('iam')
    const iac = mount('iac')
    const iaa = mount('iaa')
    await Promise.all([iam, iac, iaa])
    const exec = { signal, agent: { id: 'session-1', session: { header: { cwd: workspace } }, ctx } }
    const discover = tools.get('iax_analysis_discover')
    const found = await discover.execute({
      goal: '比较现状与设计地表，取得挖填量和共同覆盖面积', project_path: 'mine.iam',
    }, exec)
    assert.equal(found.ok, true, JSON.stringify(found))
    assert.deepEqual(found.matches.map(item => item.interface), ['iam.surface-difference'])
    const run = tools.get('iax_analysis_run')
    assert.ok(run, 'the execution entry appears after discovery')
    const other = await run.execute({
      task_id: found.task_id, interface: 'iac.surface-difference', arguments: { existing_id: 'a', design_id: 'b' },
    }, exec)
    assert.equal(other.ok, false)
    assert.match(other.refused, /not matched/u)
    const measured = await run.execute({
      task_id: found.task_id, interface: 'iam.surface-difference', arguments: { existing_id: 'a', design_id: 'b' },
    }, exec)
    assert.equal(measured.ok, true, JSON.stringify(measured))
    assert.equal(calls.filter(call => call[1] === 'measure').length, 1)
    const civil = await discover.execute({
      goal: '比较现状与设计地表，挖填方和共同覆盖面积', project_path: 'civil.iach',
    }, exec)
    assert.equal(civil.ok, true, JSON.stringify(civil))
    assert.deepEqual(civil.matches.map(item => item.interface), ['iac.surface-difference'])
    await iaa.dispose()
    const unloaded = await discover.execute({
      goal: '建筑构件资源工程量面积体积', project_path: 'building.iaa',
    }, exec)
    assert.equal(unloaded.ok, false, JSON.stringify(unloaded))
    assert.match(unloaded.refused, /No iaa algorithm bridge/u)
    await iac.dispose()
    await mount('iac')
    const changed = await run.execute({
      task_id: civil.task_id, interface: 'iac.surface-difference', arguments: { existing_id: 'a', design_id: 'b' },
    }, exec)
    assert.equal(changed.ok, false)
    assert.match(changed.refused, /interface changed/u)
  } finally {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  }
  assert.equal(tools.size, 0)
})

test('analysis discovery measures Session objects and emits scalar facts with the domain method', async () => {
  const root = mkdtempSync(join(tmpdir(), 'iax-geometry-measure-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  for (const name of ['mine.iam', 'civil.iach', 'building.iaa']) writeFileSync(join(workspace, name), '')
  writeFileSync(join(root, 'outside.iam'), '')
  const tools = new Map()
  const ctx = new Context()
  ctx.provide('tools', { guard: () => () => {}, register(tool) {
    tools.set(tool.name, tool)
    return () => tools.delete(tool.name)
  } })
  const requests = []
  try {
    await ctx.plugin({ inject, apply })
    for (const domain of ['iam', 'iac', 'iaa']) {
      const empty = async () => ({})
      ctx.effect(() => ctx.get('iaxAlgorithms').register(domain, {
        search: empty, describe: empty, run: empty,
        async measure(project, measurement, exec) {
          requests.push({ domain, project, measurement, signal: exec.signal })
          const metrics = measurement.kind === 'distance'
            ? { distance_m: 2, within_tolerance: false }
            : measurement.kind === 'resource-quantities'
              ? { length_m: 3 }
              : { cut_m3: 4, fill_m3: 0, common_m2: 2 }
          if (measurement.resource_id === 'unprojected') {
            return { ok: true, corpus: { metrics: { vertices: [[0, 0, 0]] } } }
          }
          return { ok: true, corpus: { metrics, summary: 'private native diagnostic' }, vertices: [[0, 0, 0]] }
        },
      }))
    }
    const exec = { signal, agent: { id: 'agent-measure', session: { header: { cwd: workspace } }, ctx } }
    const discover = byName([...tools.values()], 'iax_analysis_discover')
    let run
    const discoverAndRun = async (goal, project_path, args) => {
      const found = await discover.execute({ goal, project_path }, exec)
      assert.equal(found.ok, true, JSON.stringify(found))
      run ??= tools.get('iax_analysis_run')
      assert.ok(run)
      return { found, result: await run.execute({
        task_id: found.task_id, interface: found.matches[0]?.interface ?? '', arguments: args,
      }, exec) }
    }
    const { found: miningFound, result: mining } = await discoverAndRun(
      '比较现状与设计地表，挖填方和共同覆盖面积', 'mine.iam', { existing_id: 'old', design_id: 'new' },
    )
    assert.deepEqual(miningFound.matches.map(item => item.interface), ['iam.surface-difference'])
    const { found: civilFound, result: civil } = await discoverAndRun(
      '比较现状与设计地表，挖填方和共同覆盖面积', 'civil.iach', { existing_id: 'old', design_id: 'new' },
    )
    assert.deepEqual(civilFound.matches.map(item => item.interface), ['iac.surface-difference'])
    assert.deepEqual(mining.corpus.metrics, civil.corpus.metrics)
    assert.deepEqual(mining.corpus.context.quality, { method: 'vertical_heightfield_sampling', approximate: true })
    assert.deepEqual(civil.corpus.context.quality, { method: 'dual_tin' })
    assert.equal(civil.corpus.context.units.volume, 'm3')
    assert.doesNotMatch(JSON.stringify([mining, civil]), /vertices|private native diagnostic/u)
    const { result: distance } = await discoverAndRun(
      '最小距离 距离 容差', 'mine.iam', { first_id: 'road', second_id: 'solid' },
    )
    assert.deepEqual(distance.corpus.metrics, { distance_m: 2, within_tolerance: false })
    const building = await discover.execute({ goal: '最小距离 距离 容差', project_path: 'building.iaa' }, exec)
    assert.equal(building.mode, 'compose')
    assert.equal((await run.execute({
      task_id: building.task_id, interface: 'iam.distance', arguments: { first_id: 'a', second_id: 'b' },
    }, exec)).ok, false)
    await assert.rejects(discover.execute({ goal: '最小距离', project_path: '../outside.iam' }, exec), { code: 'INVALID_ARGS' })
    await assert.rejects(discover.execute({ goal: '最小距离', project_path: 'mine.iam' }, exec)
      .then(found => run.execute({
        task_id: found.task_id, interface: 'iam.distance',
        arguments: { first_id: 'road', second_id: 'solid', tolerance_m: -1 },
      }, exec)), { code: 'INVALID_ARGS' })
    await assert.rejects(discover.execute({ goal: '最小距离', project_path: 'mine.iam' }, exec)
      .then(found => run.execute({
        task_id: found.task_id, interface: 'iam.distance',
        arguments: { first_id: 'road', second_id: 'solid', vertices: [[0, 0, 0]] },
      }, exec)), { code: 'INVALID_ARGS' })
    const resource = await discover.execute({ goal: '建筑构件 资源 面积 体积', project_path: 'building.iaa' }, exec)
    assert.deepEqual(resource.matches.map(item => item.interface), ['iaa.resource-quantities'])
    await assert.rejects(run.execute({
      task_id: resource.task_id,
      interface: 'iaa.resource-quantities',
      arguments: { resource_kind: 'wall', resource_id: 'unprojected' },
    }, exec), { code: 'IAX_GEOMETRY_RESULT_INVALID' })
    assert.deepEqual(requests.map(request => request.domain), ['iam', 'iac', 'iam', 'iaa'])
    assert.ok(requests.every(request => request.signal === signal))
  } finally {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

const python = process.env.IAX_PYTHON ?? process.env.PYTHON
  ?? (process.platform === 'win32' ? 'python' : 'python3')
const skipBridge = spawnSync(python, ['-V'], { encoding: 'utf8' }).status === 0
  ? false
  : `no Python interpreter (${python})`
const bridge = fileURLToPath(new URL('../python/bridge.py', import.meta.url))

test('compose analysis runs only granted base algorithms and routes project domains', async () => {
  const root = mkdtempSync(join(tmpdir(), 'iax-program-test-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  for (const name of ['mine.iam', 'road.iach', 'building.iaa', 'project.txt']) writeFileSync(join(workspace, name), '')
  writeFileSync(join(root, 'outside.iam'), '')
  const ctx = new Context()
  const tools = new Map()
  ctx.provide('tools', { guard: () => () => {}, register(tool) {
    tools.set(tool.name, tool)
    return () => tools.delete(tool.name)
  } })
  const requests = []
  const paths = []
  let exited = true
  let result = { schema: 'iax.program-run/1', metrics: { length_m: 12.5 } }
  ctx.provide('subprocess', {
    async resolveExecutable(executable) { return executable },
    spawn(spec) {
      const request = JSON.parse(spec.stdio.stdin.data)
      requests.push(request.domain)
      paths.push(request.project_path)
      return {
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate() {},
        waitForExit: async () => exited,
        collected: { stdout: { readFrom: () => ({ text: JSON.stringify(result), lossy: false }) } },
      }
    },
  })
  const baseFor = domain => async () => [{
    id: `${domain}.base.algorithm`, title: 'Base', summary: 'Base algorithm', doc: 'Base documentation',
  }]
  const exec = { signal, agent: { id: 'agent-compose', session: { header: { cwd: workspace } }, ctx } }
  const discoverCompose = async project_path => {
    const discover = tools.get('iax_analysis_discover')
    const found = await discover.execute({ goal: '组合基础算法完成目的', project_path }, exec)
    assert.equal(found.ok, true, JSON.stringify(found))
    assert.equal(found.mode, 'compose')
    return found
  }
  const run = (found, project_path, extra = {}) => tools.get('iax_analysis_run').execute({
    task_id: found.task_id, interface: 'compose', arguments: {
      code: 'metrics = {"length_m": 12.5}', metrics: ['length_m'], project_path, ...extra,
    },
  }, exec)
  try {
    const disabled = ctx.plugin({ inject, apply })
    await disabled
    for (const domain of ['iam', 'iac', 'iaa']) {
      ctx.effect(() => ctx.get('iaxAlgorithms').register(domain, {
        search: async () => ({ entries: [] }), describe: async () => ({ entry: {} }), run: async () => ({}),
        baseAlgorithms: baseFor(domain),
      }))
    }
    const disabledTask = await discoverCompose('mine.iam')
    assert.equal((await run(disabledTask, 'mine.iam')).ok, false)
    assert.deepEqual(requests, [])
    await disabled.dispose()
    await ctx.plugin({ inject, apply }, { isolatedProgramRunner: [process.execPath] })
    for (const domain of ['iam', 'iac', 'iaa']) {
      ctx.effect(() => ctx.get('iaxAlgorithms').register(domain, {
        search: async () => ({ entries: [] }), describe: async () => ({ entry: {} }), run: async () => ({}),
        baseAlgorithms: baseFor(domain),
      }))
    }
    for (const project of ['mine.iam', 'road.iach', 'building.iaa']) {
      const found = await discoverCompose(project)
      const ran = await run(found, project)
      assert.deepEqual(ran.corpus.metrics, { length_m: 12.5 })
      assert.deepEqual(ran.ok, true)
    }
    assert.deepEqual(requests, ['iam', 'iac', 'iaa'])
    assert.deepEqual(paths, ['mine.iam', 'road.iach', 'building.iaa'].map(name => realpathSync(join(workspace, name))))
    const found = await discoverCompose('mine.iam')
    await assert.rejects(run(found, '../outside.iam'), { code: 'INVALID_ARGS' })
    assert.equal((await run(found, 'project.txt')).ok, false)
    assert.equal(requests.length, 3)
    result = { schema: 'iax.program-run/1', metrics: { length_m: [[1, 2, 3]] } }
    await assert.rejects(run(found, 'mine.iam'), { code: 'IAX_PROGRAM_RESULT_INVALID' })
    result = { schema: 'iax.program-run/1', metrics: { length_m: 4, unrequested: 1024 } }
    await assert.rejects(run(found, 'mine.iam'), { code: 'IAX_PROGRAM_RESULT_INVALID' })
    exited = false
    await assert.rejects(run(found, 'mine.iam'), { code: 'IAX_PROGRAM_TERMINATION_UNCONFIRMED' })
  } finally {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the isolated Python worker selects the platform module and emits only scalars', { skip: skipBridge }, () => {
  const root = mkdtempSync(join(tmpdir(), 'iax-program-worker-'))
  const worker = fileURLToPath(new URL('../python/program.py', import.meta.url))
  try {
    for (const [index, domain] of ['iam', 'iac', 'iaa'].entries()) {
      writeFileSync(join(root, `${domain}_algorithms.py`), `test_length = ${index + 1}\n`)
      const result = spawnSync(python, ['-B', worker], {
        encoding: 'utf8', env: { ...process.env, PYTHONPATH: root }, cwd: root,
        input: JSON.stringify({ schema: 'iax.program-run/1', domain, project_path: '/project', metrics: ['length_m'],
          code: 'print("Unpublished geometry diagnostic")\nmetrics = {"length_m": algorithms.test_length}' }),
      })
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stderr, /Unpublished geometry diagnostic/u)
      assert.deepEqual(JSON.parse(result.stdout), { schema: 'iax.program-run/1', metrics: { length_m: index + 1 } })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the shared program tool ignores legacy local execution settings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'iax-program-local-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'site.iam'), '')
  const ctx = new Context()
  const tools = new Map()
  ctx.provide('tools', { guard: () => () => {}, register(tool) {
    tools.set(tool.name, tool)
    return () => tools.delete(tool.name)
  } })
  let spec
  ctx.provide('subprocess', {
    async resolveExecutable(executable) { return executable },
    spawn(value) {
      spec = value
      return {
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate() {},
        waitForExit: async () => true,
        collected: { stdout: { readFrom: () => ({ text: JSON.stringify({
          schema: 'iax.program-run/1', metrics: { ok: true },
        }), lossy: false }) } },
      }
    },
  })
  const previous = process.env.IAX_ALLOW_UNSAFE_PROGRAMS
  const previousRunner = process.env.IAX_PROGRAM_RUNNER_JSON
  process.env.IAX_ALLOW_UNSAFE_PROGRAMS = '1'
  process.env.IAX_PROGRAM_RUNNER_JSON = JSON.stringify([process.execPath])
  try {
    await ctx.plugin({ inject, apply })
    const exec = { signal, agent: { id: 'agent-local', session: { header: { cwd: workspace } }, ctx } }
    const result = await tools.get('iax_program_run').execute({
      project_path: 'site.iam', code: 'metrics = {"ok": True}', metrics: ['ok'],
    }, exec)
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(spec, undefined)
  } finally {
    if (previous === undefined) delete process.env.IAX_ALLOW_UNSAFE_PROGRAMS
    else process.env.IAX_ALLOW_UNSAFE_PROGRAMS = previous
    if (previousRunner === undefined) delete process.env.IAX_PROGRAM_RUNNER_JSON
    else process.env.IAX_PROGRAM_RUNNER_JSON = previousRunner
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the isolated Python worker enforces granted algorithms and direct function paths', { skip: skipBridge }, () => {
  const root = mkdtempSync(join(tmpdir(), 'iax-program-restricted-'))
  const worker = fileURLToPath(new URL('../python/program.py', import.meta.url))
  const moduleDir = join(root, 'iam_algorithms')
  mkdirSync(moduleDir)
  writeFileSync(join(moduleDir, '__init__.py'), [
    'from . import geometry',
    'class Library:',
    '    def invoke(self, algorithm_id, **arguments):',
    '        return {"id": algorithm_id, "arguments": arguments}',
    '    def discover(self, query=None, **options):',
    '        return [{"id": "allowed.algo"}, {"id": "denied.algo"}]',
  ].join('\n'))
  writeFileSync(join(moduleDir, 'geometry.py'), [
    'def allowed_fn():',
    '    return 1',
    'def denied_fn():',
    '    return 2',
  ].join('\n'))
  try {
    const code = [
      'library = algorithms.Library()',
      'assert library.invoke("allowed.algo")["id"] == "allowed.algo"',
      'blocked = 0',
      'try:',
      '    library.invoke("denied.algo")',
      'except PermissionError:',
      '    blocked += 1',
      'assert blocked == 1',
      'assert algorithms.geometry.allowed_fn() == 1',
      'try:',
      '    algorithms.geometry.denied_fn()',
      'except PermissionError:',
      '    blocked += 1',
      'assert blocked == 2',
      'try:',
      '    import iam_algorithms',
      'except PermissionError:',
      '    blocked += 1',
      'assert blocked == 3',
      'metrics = {"ok": True}',
    ].join('\n')
    const result = spawnSync(python, ['-B', worker], {
      encoding: 'utf8', env: { ...process.env, PYTHONPATH: root }, cwd: root,
      input: JSON.stringify({
        schema: 'iax.program-run/1', domain: 'iam', project_path: '/project', metrics: ['ok'], code,
        allowed_algorithms: ['allowed.algo'], allowed_direct_functions: ['iam_algorithms.geometry.allowed_fn'],
      }),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), { schema: 'iax.program-run/1', metrics: { ok: true } })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** A fake domain package: four entries covering direct, invoke and legacy routes. */
function fakePackage() {
  const root = mkdtempSync(join(tmpdir(), 'iax-catalog-'))
  const packageDir = join(root, 'iac_algorithms')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, '__init__.py'), [
    'import os',
    '',
    'class IacError(Exception):',
    '    status = 1',
    '',
    'class Refusal(Exception):',
    '    status = 2',
    '',
    'class Library:',
    '    def __init__(self, providers=None):',
    '        self._catalog = {',
    "            'catalog_version': 1, 'algorithm_version': 1, 'abi_version': 1,",
    "            'algorithms': [",
    "                {'id': 'iac.sample.run', 'operation': 'inspect', 'call_kind': 'direct',",
    "                 'python_direct': 'iac_algorithms.direct.iac__sample__run', 'inputs': []},",
    "                {'id': 'iac.sample.invoke', 'call_kind': 'invoke', 'inputs': []},",
    "                {'id': 'iac.sample.legacy', 'inputs': []},",
    "                {'id': 'iac.sample.refuse', 'call_kind': 'direct',",
    "                 'python_direct': 'iac_algorithms.direct.iac__sample__refuse', 'inputs': []},",
    "                {'id': 'iac.sample.measure', 'operation': 'measure', 'call_kind': 'invoke',",
    "                 'inputs': [{'name': 'project_path', 'required': True}]},",
    '            ],',
    '        }',
    '',
    '    @property',
    '    def catalog(self):',
    '        return self._catalog',
    '',
    '    def describe(self, algorithm_id):',
    "        for entry in self._catalog['algorithms']:",
    "            if entry['id'] == algorithm_id:",
    '                return entry',
    "        raise IacError('unknown id')",
    '',
    '    def invoke(self, algorithm_id, arguments=None, **kwargs):',
    "        if algorithm_id == 'iac.sample.measure':",
    "            return {'length_m': 12.5, 'vertices': [[1, 2, 3]], 'grid': {'area_m2': 3, 'raw': [[4, 5]]}, 'project_path': arguments['project_path']}",
    "        return {'route': 'invoke', 'algorithm': algorithm_id, 'arguments': arguments}",
    '',
    'class CivilProject:',
    '    def __init__(self, path):',
    '        self._path = path',
    '        self.closed = False',
    '',
    '    @staticmethod',
    '    def from_file(path):',
    '        return CivilProject(path)',
    '',
    '    def inspect(self, **arguments):',
    "        if arguments.get('exit_worker'):",
    '            os._exit(7)',
    "        return {'route': 'handle', 'path': self._path, 'arguments': arguments}",
    '',
    '    def close(self):',
    '        self.closed = True',
    '',
  ].join('\n'))
  writeFileSync(join(packageDir, 'direct.py'), [
    'from . import Refusal',
    '',
    'def iac__sample__run(**arguments):',
    "    return {'route': 'direct', 'arguments': arguments}",
    '',
    'def iac__sample__refuse(**arguments):',
    "    raise Refusal('not today')",
    '',
  ].join('\n'))
  return root
}

function runBridge(root, id, arguments_) {
  const result = spawnSync(python, ['-X', 'utf8', bridge, 'invoke', '--domain', 'iac', '--id', id], {
    encoding: 'utf8',
    input: JSON.stringify({ arguments: arguments_ }),
    env: { ...process.env, IAC_PYTHON_PACKAGE_DIR: root, PYTHONIOENCODING: 'utf-8' },
  })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test('agent discovery and dispatch respect a restriction on the resolved operation', { skip: skipBridge }, async () => {
  const root = fakePackage()
  const session = createAlgorithmSession({ domain: 'iac', packageDir: root, python })
  try {
    const localOnly = 'Use the local summary for the needed facts.'
    const schemas = entry => entry.operation === 'inspect' ? { localOnly } : undefined
    const id = 'iac.sample.run'
    const tools = catalogTools(domain({
      list: async () => ({ entries: [{ id, operation: 'inspect' }] }),
      schemas,
      run: (selectedId, args, exec) => runCatalogAlgorithm(session, selectedId, args, exec, schemas, 'iac_algorithm_search'),
    }))
    const search = byName(tools, 'iac_algorithm_search')
    const describe = byName(tools, 'iac_algorithm_describe')
    const run = byName(tools, 'iac_algorithm_run')
    const exec = { signal, agent: {} }
    const error = { name: 'HarnessError', code: 'IAX_MODEL_DATA_BLOCKED', message: localOnly }
    assert.deepEqual(await search.execute({}, exec), { total: 0, entries: [] })
    await assert.rejects(describe.execute({ id }, exec), error)
    await assert.rejects(run.execute({ id }, exec), error)
    await assert.rejects(run.execute({ id, arguments: { $handle: '1' } }, exec), error)
    assert.equal((await run.execute({ id }, { signal })).route, 'direct')
  } finally {
    await session.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('shared measurement results contain only approved values from the Session project', { skip: skipBridge }, async () => {
  const root = fakePackage()
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'inside.iac'), '')
  writeFileSync(join(root, 'outside.iac'), '')
  const session = createAlgorithmSession({ domain: 'iac', packageDir: root, python })
  try {
    const provider = sharedCatalogProvider({ list: exec => readPythonCatalog(session, exec.signal) },
      session, new Map([['measure', ['length_m', 'grid.area_m2']]]))
    const exec = { signal, agent: { session: { header: { cwd: workspace } } } }
    const id = 'iac.sample.measure'
    const search = await provider.search({}, exec)
    assert.deepEqual(search.entries.map(entry => entry.id), [id])
    assert.equal(search.entries[0].execution, 'iax_algorithm_run')
    const description = await provider.describe({ id }, exec)
    assert.equal(description.id, id)
    assert.match(description.result.description, /length_m, grid\.area_m2/u)
    assert.deepEqual(await provider.run({ id, arguments: { project_path: 'inside.iac' } }, exec), {
      ok: true,
      corpus: { schema: 'iax.model-corpus/1', source: { kind: 'algorithm', id }, summary: 'Local measurement completed.', metrics: { length_m: 12.5, 'grid.area_m2': 3 } },
    })
    assert.equal((await provider.run({ id: 'iac.sample.run' }, exec)).ok, false)
    await assert.rejects(provider.run({ id, arguments: { project_path: '../outside.iac' } }, exec), { code: 'INVALID_ARGS' })
    await assert.rejects(provider.run({ id, arguments: { $handle: '1' } }, exec), { code: 'INVALID_ARGS' })
  } finally {
    await session.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the bridge runs a direct entry through its generated function', { skip: skipBridge }, () => {
  const root = fakePackage()
  try {
    const args = { value: 2, project: { levels: [] }, points: [[0, 0, 0]] }
    const value = runBridge(root, 'iac.sample.run', args)
    assert.equal(value.route, 'direct')
    assert.deepEqual(value.arguments, args)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the bridge falls back to Library.invoke for invoke and legacy entries', { skip: skipBridge }, () => {
  const root = fakePackage()
  try {
    for (const id of ['iac.sample.invoke', 'iac.sample.legacy']) {
      const value = runBridge(root, id, { value: 2 })
      assert.equal(value.route, 'invoke')
      assert.equal(value.algorithm, id)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a status-2 refusal from a direct entry is a value', { skip: skipBridge }, () => {
  const root = fakePackage()
  try {
    assert.deepEqual(runBridge(root, 'iac.sample.refuse', {}),
      { ok: false, status: 2, refused: 'not today' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('serve keeps a project handle alive for a later invoke', { skip: skipBridge }, () => {
  const root = fakePackage()
  try {
    const requests = [
      { method: 'handle', action: 'open', path: 'road.iac' },
      { method: 'invoke', id: 'iac.sample.run', arguments: { $handle: '1', value: 2 } },
      { method: 'handle', action: 'document', handle: '1' },
      { method: 'handle', action: 'close', handle: '1' },
      { method: 'invoke', id: 'iac.sample.run', arguments: { $handle: '1' } },
      { method: 'handle', action: 'open', document: { id: 'p' } },
      { method: 'invoke', id: 'iac.sample.refuse', arguments: {} },
    ]
    const result = spawnSync(python, ['-X', 'utf8', bridge, 'serve', '--domain', 'iac'], {
      encoding: 'utf8',
      input: requests.map(request => JSON.stringify(request)).join('\n') + '\n',
      env: { ...process.env, IAC_PYTHON_PACKAGE_DIR: root, PYTHONIOENCODING: 'utf-8' },
    })
    assert.equal(result.status, 0, result.stderr)
    const responses = result.stdout.trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(responses[0].value, { handle: '1', path: 'road.iac', closed: false })
    assert.equal(responses[1].value.route, 'handle')
    assert.equal(responses[1].value.path, 'road.iac')
    assert.deepEqual(responses[1].value.arguments, { value: 2 })
    assert.match(responses[2].value.refused, /no document/u)
    assert.deepEqual(responses[3].value, { handle: '1', closed: true })
    assert.match(responses[4].value.refused, /not open/u)
    assert.match(responses[5].value.refused, /file path only/u)
    assert.deepEqual(responses[6].value, { ok: false, status: 2, refused: 'not today' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an open handle is replayed after the worker exits unexpectedly', { skip: skipBridge }, async () => {
  const root = fakePackage()
  const session = createAlgorithmSession({ domain: 'iac', python, packageDir: root })
  try {
    const opened = await session.handle('open', { path: 'road.iac' }, signal)
    assert.equal(opened.handle, 'h1')
    await assert.rejects(
      session.invoke('iac.sample.run', { $handle: opened.handle, exit_worker: true }, signal),
      { code: 'ALGORITHM_BRIDGE_FAILED' },
    )
    const value = await session.invoke('iac.sample.run', { $handle: opened.handle }, signal)
    assert.equal(value.route, 'handle')
    assert.deepEqual(value.arguments, {})
  } finally {
    session.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
