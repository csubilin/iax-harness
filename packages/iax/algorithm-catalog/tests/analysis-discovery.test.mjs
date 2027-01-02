import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'

import { apply, inject } from '../lib/index.js'

const signal = new AbortController().signal

function agentWithTools(id, cwd) {
  const runTools = new Map()
  const register = tool => {
    runTools.set(tool.name, tool)
    return () => runTools.delete(tool.name)
  }
  return {
    id,
    session: { header: { cwd } },
    ctx: { tools: { register } },
    runTools,
  }
}

function fakeProvider(overrides = {}) {
  const calls = []
  const provider = {
    calls,
    search: async () => ({ entries: [] }),
    describe: async ({ id }) => ({ entry: { id, title: id, summary: '', doc: '' } }),
    run: async args => { calls.push(['run', args]); return { ok: true, corpus: { metrics: {} } } },
    measure: async (project, measurement, exec) => {
      calls.push(['measure', project, measurement, exec.signal])
      if (measurement.kind === 'surface-difference') {
        return { ok: true, raw: [[0, 0, 0]], corpus: { metrics: { cut_m3: 4, fill_m3: 1, common_m2: 2, coverage_ratio: 0.8 } } }
      }
      if (measurement.kind === 'distance') {
        return { ok: true, corpus: { metrics: { distance_m: 2, within_tolerance: false } } }
      }
      if (measurement.kind === 'pipe-quantities') {
        return { ok: true, corpus: { metrics: { length_m: 7, horizontal_m: 6, falling_grade: 0.1 } } }
      }
      return { ok: true, corpus: { metrics: { length_m: 3 } } }
    },
    ...overrides,
  }
  return provider
}

async function setup(t, { config, subprocess, providers } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'iax-analysis-discovery-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  for (const name of ['mine.iam', 'road.iach', 'building.iaa']) writeFileSync(join(workspace, name), '')
  const tools = new Map()
  const guards = []
  const ctx = new Context()
  let turn = 1
  ctx.provide('agents', { turnBoundaryOf: () => ({ openTurnStartSeq: turn }) })
  ctx.provide('tools', {
    register(tool) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    },
    guard(check) {
      guards.push(check)
      return () => {
        const index = guards.indexOf(check)
        if (index >= 0) guards.splice(index, 1)
      }
    },
  })
  if (subprocess !== undefined) ctx.provide('subprocess', subprocess)
  await ctx.plugin({ inject, apply }, config ?? {})
  const registry = ctx.get('iaxAlgorithms')
  for (const [domain, provider] of Object.entries(providers ?? {})) {
    ctx.effect(() => registry.register(domain, provider))
  }
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  return { ctx, tools, guards, workspace, setTurn: value => { turn = value } }
}

test('analysis discovery registers only the discovery entry and gates matched interfaces', async t => {
  const iam = fakeProvider()
  const iac = fakeProvider()
  const { tools, guards, workspace } = await setup(t, { providers: { iam, iac } })
  const sharedTools = [
    'iax_algorithm_describe', 'iax_algorithm_run', 'iax_algorithm_search',
    'iax_analysis_discover', 'iax_geometry_measure', 'iax_program_run',
  ]
  assert.deepEqual([...tools.keys()].sort(), sharedTools)
  assert.equal(guards.length, 1)
  const discover = tools.get('iax_analysis_discover')
  const agent = agentWithTools('agent-1', workspace)
  const exec = { signal, agent }
  const denialCode = name => guards[0]({ name, agent })?.info?.code
  for (const name of ['iax_geometry_measure', 'iax_program_run', 'iam_program_run', 'iac_tin_earthwork', 'iaa_measure']) {
    assert.equal(denialCode(name), 'IAX_ANALYSIS_DISCOVERY_REQUIRED')
  }
  const found = await discover.execute({
    goal: '需要比较现状与设计地表，取得挖填量和共同覆盖面积',
    project_path: 'mine.iam',
  }, exec)
  assert.equal(found.ok, true, JSON.stringify(found))
  assert.equal(found.mode, 'direct')
  assert.deepEqual(found.matches.map(item => item.interface), ['iam.surface-difference'])
  assert.deepEqual(found.matches[0].parameters.properties.existing_id.type, 'string')
  assert.deepEqual(found.matches[0].parameters.required, ['existing_id', 'design_id'])
  assert.equal(found.matches[0].parameters.properties.project_path !== undefined, true)
  assert.equal(agent.runTools.has('iax_analysis_run'), true)
  assert.deepEqual([...tools.keys()].sort(), sharedTools)
  assert.equal(denialCode('iam_geometry_measure'), 'IAX_ANALYSIS_DISCOVERY_REQUIRED')
  assert.equal(denialCode('iax_geometry_measure'), 'IAX_ANALYSIS_DISCOVERY_REQUIRED')

  const run = agent.runTools.get('iax_analysis_run')
  await assert.rejects(run.execute({
    task_id: found.task_id, interface: 'iam.surface-difference', arguments: { existing_id: 's1' },
  }, exec), { name: 'ToolArgsError' })
  const unmatched = await run.execute({
    task_id: found.task_id, interface: 'iam.distance', arguments: { first_id: 'a', second_id: 'b' },
  }, exec)
  assert.equal(unmatched.ok, false)
  assert.match(unmatched.refused, /not matched/u)
  const foreign = await run.execute({
    task_id: found.task_id, interface: 'iam.surface-difference', arguments: { existing_id: 's1', design_id: 's2' },
  }, { signal, agent: agentWithTools('agent-1', workspace) })
  assert.equal(foreign.ok, false)
  assert.match(foreign.refused, /Unknown, expired/u)

  const measured = await run.execute({
    task_id: found.task_id,
    interface: 'iam.surface-difference',
    arguments: { existing_id: 's1', design_id: 's2' },
  }, exec)
  assert.equal(measured.ok, true, JSON.stringify(measured))
  assert.deepEqual(measured.corpus.metrics, { cut_m3: 4, fill_m3: 1, common_m2: 2, coverage_ratio: 0.8 })
  assert.doesNotMatch(JSON.stringify(measured), /raw/u)
  assert.equal(iam.calls.length, 1)
  assert.equal(iam.calls[0][0], 'measure')
  assert.equal(iam.calls[0][2].kind, 'surface-difference')
  assert.equal(iam.calls[0][3], signal)

  const iacFound = await discover.execute({
    goal: 'compare existing and design surface cut fill common coverage',
    project_path: 'road.iach',
  }, exec)
  assert.equal(iacFound.ok, true, JSON.stringify(iacFound))
  assert.deepEqual(iacFound.matches.map(item => item.interface), ['iac.surface-difference'])
  const iacMeasured = await run.execute({
    task_id: iacFound.task_id,
    interface: 'iac.surface-difference',
    arguments: { existing_id: 'old', design_id: 'new' },
  }, exec)
  assert.equal(iacMeasured.ok, true, JSON.stringify(iacMeasured))
  assert.equal(iac.calls.length, 1)
})

test('a discovery expires at the next turn and a matched project cannot be replaced', async t => {
  const iam = fakeProvider()
  const iac = fakeProvider()
  const { tools, workspace, setTurn } = await setup(t, { providers: { iam, iac } })
  const agent = agentWithTools('session-turns', workspace)
  const exec = { signal, agent }
  const discover = tools.get('iax_analysis_discover')
  const found = await discover.execute({ goal: 'surface cut fill', project_path: 'mine.iam' }, exec)
  const run = agent.runTools.get('iax_analysis_run')
  const args = { task_id: found.task_id, interface: 'iam.surface-difference',
    arguments: { existing_id: 'old', design_id: 'new' } }
  const otherProject = await run.execute({ ...args, arguments: { ...args.arguments, project_path: 'road.iach' } }, exec)
  assert.equal(otherProject.ok, false)
  setTurn(2)
  assert.equal((await run.execute(args, exec)).ok, false)
  assert.deepEqual(iam.calls, [])
  assert.deepEqual(iac.calls, [])
})

test('analysis discovery binds project type and supports provider capabilities', async t => {
  const iam = fakeProvider({
    capabilities: async () => [{
      id: 'custom-report',
      title: '本地检查报告',
      summary: '生成指定的本地检查报告',
      keywords: ['报告', 'report'],
      parameters: {
        type: 'object',
        properties: { project_path: { type: 'string' }, mode: { type: 'string' } },
        required: ['mode'],
        additionalProperties: false,
      },
      execute: async args => ({ ok: true, report: args.mode, project: args.project_path }),
    }],
  })
  const { tools, workspace } = await setup(t, { providers: { iam } })
  const discover = tools.get('iax_analysis_discover')
  const agent = agentWithTools('agent-1', workspace)
  const exec = { signal, agent }
  const found = await discover.execute({ goal: '生成报告 report', project_path: 'mine.iam' }, exec)
  assert.equal(found.ok, true, JSON.stringify(found))
  assert.deepEqual(found.matches.map(item => item.interface), ['iam.custom-report'])
  const run = agent.runTools.get('iax_analysis_run')
  const result = await run.execute({
    task_id: found.task_id,
    interface: 'iam.custom-report',
    arguments: { mode: 'summary' },
  }, exec)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.report, 'summary')
  assert.match(result.project, /mine\.iam$/u)
  const mismatch = await discover.execute({ goal: '生成报告', project_type: 'iac' }, exec)
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.refused, /No iac algorithm bridge/u)
})

test('analysis discovery invalidates a task when the bound project changes', async t => {
  const iam = fakeProvider()
  const { tools, workspace } = await setup(t, { providers: { iam } })
  const discover = tools.get('iax_analysis_discover')
  const agent = agentWithTools('agent-stamp', workspace)
  const exec = { signal, agent }
  const found = await discover.execute({
    goal: '比较现状与设计地表，取得挖填量和共同覆盖面积', project_path: 'mine.iam',
  }, exec)
  assert.equal(found.ok, true, JSON.stringify(found))
  writeFileSync(join(workspace, 'mine.iam'), 'changed project bytes')
  const run = agent.runTools.get('iax_analysis_run')
  const stale = await run.execute({
    task_id: found.task_id,
    interface: 'iam.surface-difference',
    arguments: { existing_id: 'old', design_id: 'new' },
  }, exec)
  assert.equal(stale.ok, false)
  assert.match(stale.refused, /Unknown, expired, changed-project/u)
  const rediscovered = await discover.execute({
    goal: '比较现状与设计地表，取得挖填量和共同覆盖面积', project_path: 'mine.iam',
  }, exec)
  assert.equal(rediscovered.ok, true, JSON.stringify(rediscovered))
  const fresh = await run.execute({
    task_id: rediscovered.task_id,
    interface: 'iam.surface-difference',
    arguments: { existing_id: 'old', design_id: 'new' },
  }, exec)
  assert.equal(fresh.ok, true, JSON.stringify(fresh))
})

test('shared IAX algorithm and geometry tools use every domain provider', async t => {
  const iam = fakeProvider()
  const iac = fakeProvider()
  const iaa = fakeProvider()
  const { tools, workspace } = await setup(t, { providers: { iam, iac, iaa } })
  const agent = agentWithTools('agent-shared', workspace)
  const exec = { signal, agent }
  const search = tools.get('iax_algorithm_search')
  const describe = tools.get('iax_algorithm_describe')
  const algorithmRun = tools.get('iax_algorithm_run')
  const geometry = tools.get('iax_geometry_measure')
  for (const domain of ['iam', 'iac', 'iaa']) {
    await search.execute({ domain, query: 'mesh' }, exec)
    await describe.execute({ domain, id: `${domain}.sample` }, exec)
    await algorithmRun.execute({ domain, id: `${domain}.sample`, arguments: { value: 1 } }, exec)
  }
  assert.equal(iam.calls.length + iac.calls.length + iaa.calls.length, 3)
  const measured = [
    ['mine.iam', { kind: 'distance', first_id: 'a', second_id: 'b' }],
    ['mine.iam', { kind: 'surface-difference', existing_id: 'old', design_id: 'new' }],
    ['road.iach', { kind: 'surface-difference', existing_id: 'old', design_id: 'new' }],
    ['road.iach', { kind: 'pipe-quantities', network_id: 'net', pipe_id: 'p1' }],
    ['building.iaa', { kind: 'resource-quantities', resource_kind: 'wall', resource_id: 'w1' }],
  ]
  for (const [project_path, measurement] of measured) {
    const result = await geometry.execute({ project_path, measurement }, exec)
    assert.equal(result.ok, true, JSON.stringify(result))
  }
  assert.equal(iam.calls.filter(call => call[0] === 'measure').length, 2)
  assert.equal(iac.calls.filter(call => call[0] === 'measure').length, 2)
  assert.equal(iaa.calls.filter(call => call[0] === 'measure').length, 1)
})

test('analysis discovery falls back to compose docs and scoped isolated program execution', async t => {
  let request
  const subprocess = {
    async resolveExecutable(executable) { return executable },
    spawn(spec) {
      request = JSON.parse(spec.stdio.stdin.data)
      return {
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate() {},
        waitForExit: async () => true,
        collected: { stdout: { readFrom: () => ({ text: JSON.stringify({
          schema: 'iax.program-run/1', metrics: { value: 3 },
        }), lossy: false }) } },
      }
    },
  }
  const iam = fakeProvider({
    baseAlgorithms: async ({ goal }) => [{
      id: 'geometry.boolean.intersection',
      title: 'Boolean intersection',
      summary: 'Intersect two shapes',
      doc: 'Use algorithms.Library().invoke("geometry.boolean.intersection", ...)',
      call_kind: 'invoke',
    }],
  })
  const { tools, workspace } = await setup(t, {
    config: { isolatedProgramRunner: [process.execPath] },
    subprocess,
    providers: { iam },
  })
  const discover = tools.get('iax_analysis_discover')
  const agent = agentWithTools('agent-compose', workspace)
  const exec = { signal, agent }
  const found = await discover.execute({ goal: '布尔求交组合分析', project_path: 'mine.iam' }, exec)
  assert.equal(found.ok, true, JSON.stringify(found))
  assert.equal(found.mode, 'compose')
  assert.equal(found.base_algorithms[0].id, 'geometry.boolean.intersection')
  assert.match(found.base_algorithms[0].doc, /Library\(\)\.invoke/u)
  const run = agent.runTools.get('iax_analysis_run')
  const refused = await run.execute({
    task_id: found.task_id, interface: 'iam.distance', arguments: {},
  }, exec)
  assert.equal(refused.ok, false)
  assert.match(refused.refused, /not matched/u)
  const onlyMining = await discover.execute({ goal: '布尔求交组合分析', project_type: 'iam' }, exec)
  const otherDomain = await run.execute({
    task_id: onlyMining.task_id, interface: 'compose',
    arguments: { project_path: 'road.iach', code: 'metrics = {"value": 3}', metrics: ['value'] },
  }, exec)
  assert.equal(otherDomain.ok, false)
  assert.equal(request, undefined)
  const direct = await run.execute({
    task_id: found.task_id, interface: 'geometry.boolean.intersection',
    arguments: { project_path: 'road.iach' },
  }, exec)
  assert.equal(direct.ok, false)
  assert.deepEqual(iam.calls, [])
  const ran = await run.execute({
    task_id: found.task_id,
    interface: 'compose',
    arguments: { code: 'metrics = {"value": 3}', metrics: ['value'] },
  }, exec)
  assert.equal(ran.ok, true, JSON.stringify(ran))
  assert.deepEqual(ran.corpus.metrics, { value: 3 })
  assert.equal(request.domain, 'iam')
  assert.deepEqual(request.allowed_algorithms, ['geometry.boolean.intersection'])
  assert.match(request.project_path, /mine\.iam$/u)
})
