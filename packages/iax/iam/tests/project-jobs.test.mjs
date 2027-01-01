import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { cleanup, loadToolHost, pluginRoot, workspace } from './helpers.mjs'

after(cleanup)

const { tools } = await loadToolHost('algorithm-bridge', ['tools'])
const exec = { signal: new AbortController().signal, agent: {} }
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u

test('project queries reject unsupported arguments before opening the workspace', async () => {
  let probed = false
  const run = tools.createProjectJobRunner({}, async () => {
    probed = true
    return undefined
  })
  const tool = tools.projectJobTool(run)
  for (const args of [
    {}, { operation: 'vertices' }, { operation: 'inventory', path: 'project.json' },
    { operation: 'objects', document: 'mine', limit: 0 }, { operation: 'objects', document: 'mine', offset: -1 },
    { operation: 'relation', left: { document: 'a', kind: 'surface', resource: 'x' }, right: {} },
    { operation: 'distance', left: { document: 'a', kind: 's', resource: 'x', revision: '1' }, right: { document: 'b', kind: 't', resource: 'y', revision: '1' }, tolerance_m: -1 },
    { operation: 'section', references: Array(9).fill({ document: 'a', kind: 's', resource: 'x', revision: '1' }), origin: [0, 0, 0], normal: [0, 0, 1] },
    { operation: 'section', references: [{ document: 'a', kind: 's', resource: 'x', revision: '1' }], origin: [0, 0], normal: [0, 0, 1] },
    { operation: 'surface-difference', existing: { document: 'a', kind: 's', resource: 'x', revision: '1' }, design: { document: 'b', kind: 's', resource: 'y', revision: '1' }, resolution: 4 },
  ]) {
    assert.deepEqual(await tool.execute(args, exec), { status: 'needs_input' }, JSON.stringify(args))
  }
  assert.equal(probed, false)
})

test('protected project queries require the calling workspace', async () => {
  const space = workspace()
  const run = tools.createProjectJobRunner({ workspace: space.root }, async () => undefined, () => true)
  assert.deepEqual(await run({ operation: 'inventory' }, exec), { status: 'unavailable' })
})

test('project query results keep only closed approved fact shapes', async () => {
  const space = workspace()
  const script = (payload) => {
    const file = space.write('project-payload.json', JSON.stringify(payload))
    return space.write('project-bridge.py', [
      'import sys',
      `print(open(${JSON.stringify(file)}, encoding="utf-8").read())`,
      'print("PRIVATE_STDERR_MARKER", file=sys.stderr)',
    ].join('\n'))
  }
  const run = (payload) => tools.createProjectJobRunner({ bridge: script(payload) }, async () => space.root)
  const invoke = async (payload, args) => tools.projectJobTool(run(payload)).execute(args, exec)

  for (const [args, payload, expected] of [
    [{ operation: 'inventory' }, { status: 'complete', documents: { mine: 'iam', building: 'iaa' }, revisions: { mine: '1', building: '3' } },
      { status: 'complete', documents: { mine: 'iam', building: 'iaa' }, revisions: { mine: '1', building: '3' } }],
    [{ operation: 'objects', document: 'mine', kind: 'surface' },
      { status: 'complete', objects: ['tunnel-shell-001'], next_offset: 16, next_cursor: null },
      { status: 'complete', objects: ['tunnel-shell-001'], next_offset: 16, next_cursor: null }],
    [{ operation: 'objects', document: 'drawing', kind: 'entity', limit: 1 },
      { status: 'complete', objects: ['block-a/83'], next_offset: null, next_cursor: 'ZDE' },
      { status: 'complete', objects: ['block-a/83'], next_offset: null, next_cursor: 'ZDE' }],
    [{ operation: 'attribute', document: 'building', kind: 'slab', resource: 'slab-ground', revision: '1' },
      { status: 'complete', fields: { id: 'slab-ground', area_m2: 54.5, open: false } },
      { status: 'complete', fields: { id: 'slab-ground', area_m2: 54.5, open: false } }],
    [{ operation: 'relation', left: { document: 'building', kind: 'slab', resource: 'slab-ground', revision: '1' }, right: { document: 'terrain', kind: 'grid_surface', resource: 'terrain', revision: '1' } },
      { status: 'complete', relation: 'penetration' }, { status: 'complete', relation: 'penetration' }],
    [{ operation: 'distance', left: { document: 'road', kind: 'tin', resource: 'grade', revision: '1' }, right: { document: 'building', kind: 'slab', resource: 'slab-ground', revision: '1' } },
      { status: 'complete', distance_m: 6.0, intersects: false },
      { status: 'complete', distance_m: 6.0, intersects: false }],
    [{ operation: 'measure', document: 'building', kind: 'slab', resource: 'slab-ground', revision: '1' },
      { status: 'complete', area_m2: 116.4, volume_m3: 10.8 },
      { status: 'complete', area_m2: 116.4, volume_m3: 10.8 }],
    [{ operation: 'surface-difference', existing: { document: 'a', kind: 's', resource: 'x', revision: '1' }, design: { document: 'b', kind: 's', resource: 'y', revision: '1' } },
      { status: 'complete', cut_volume_m3: 10.5, fill_volume_m3: 2.5, net_volume_m3: 8.0, overlap_area_m2: 20.0, coverage_ratio: 0.9 },
      { status: 'complete', cut_volume_m3: 10.5, fill_volume_m3: 2.5, net_volume_m3: 8.0, overlap_area_m2: 20.0, coverage_ratio: 0.9 }],
    [{ operation: 'section', references: [{ document: 'a', kind: 's', resource: 'x', revision: '1' }], origin: [0, 0, 1], normal: [0, 0, 1] },
      { status: 'complete', segments: 4, length_m: 12.5, loops: 1, closed_loops: 1, area_m2: 3.5, has_intersection: true },
      { status: 'complete', segments: 4, length_m: 12.5, loops: 1, closed_loops: 1, area_m2: 3.5, has_intersection: true }],
  ]) {
    const result = await invoke(payload, args)
    assert.match(result.run_id, UUID)
    assert.deepEqual({ ...result, run_id: undefined }, { ...expected, run_id: undefined })
    assert.doesNotMatch(tools.projectJobTool(run(payload)).output.render({}, result)[0].text, /PRIVATE_/)
  }

  for (const [args, payload] of [
    [{ operation: 'inventory' }, { status: 'complete', documents: { mine: 'iam' }, revisions: { mine: '1' }, path: 'C:/private/project.json' }],
    [{ operation: 'inventory' }, { status: 'complete', documents: { mine: 'unknown' }, revisions: { mine: '1' } }],
    [{ operation: 'inventory' }, { status: 'complete', documents: { mine: 'iam' }, revisions: { mine: 'C:/private' } }],
    [{ operation: 'inventory' }, { status: 'complete', documents: { mine: 'iam' } }],
    [{ operation: 'objects', document: 'mine', kind: 'surface' }, { status: 'complete', objects: ['a'], next_offset: null, next_cursor: null, geometry: [] }],
    [{ operation: 'objects', document: 'drawing', kind: 'entity' }, { status: 'complete', objects: ['a'], next_offset: null, next_cursor: 'bad cursor!' }],
    [{ operation: 'objects', document: 'drawing', kind: 'entity' }, { status: 'complete', objects: ['/etc/passwd'], next_offset: null, next_cursor: null }],
    [{ operation: 'objects', document: 'drawing', kind: 'entity' }, { status: 'complete', objects: ['a..b'], next_offset: null, next_cursor: null }],
    [{ operation: 'relation', left: { document: 'a', kind: 'k', resource: 'r', revision: '1' }, right: { document: 'b', kind: 'k', resource: 'r', revision: '1' } },
      { status: 'complete', relation: 'exploded' }],
    [{ operation: 'distance', left: { document: 'a', kind: 'k', resource: 'r', revision: '1' }, right: { document: 'b', kind: 'k', resource: 'r', revision: '1' } },
      { status: 'complete', distance_m: -1, intersects: false }],
    [{ operation: 'measure', document: 'building', kind: 'slab', resource: 'slab-ground', revision: '1' },
      { status: 'complete', area_m2: 1, vertices: [[1, 2, 3]] }],
    [{ operation: 'section', references: [{ document: 'a', kind: 's', resource: 'x', revision: '1' }], origin: [0, 0, 1], normal: [0, 0, 1] },
      { status: 'complete', segments: 4, length_m: 1, loops: 1, closed_loops: 1, area_m2: 1, has_intersection: true, coordinates: [1, 2, 3] }],
    [{ operation: 'section', references: [{ document: 'a', kind: 's', resource: 'x', revision: '1' }], origin: [0, 0, 1], normal: [0, 0, 1] },
      { status: 'complete', segments: -1, length_m: 1, loops: 1, closed_loops: 1, area_m2: 1, has_intersection: true }],
    [{ operation: 'surface-difference', existing: { document: 'a', kind: 's', resource: 'x', revision: '1' }, design: { document: 'b', kind: 's', resource: 'y', revision: '1' } },
      { status: 'complete', cut_volume_m3: 1, fill_volume_m3: 1, net_volume_m3: 0, overlap_area_m2: 1, coverage_ratio: 1.5 }],
  ]) {
    assert.deepEqual(await invoke(payload, args), { status: 'unavailable' }, JSON.stringify(payload))
  }
  for (const status of ['needs_input', 'failed']) {
    assert.deepEqual(await invoke({ status }, { operation: 'inventory' }), { status })
    assert.deepEqual(await invoke({ status, message: 'C:/private/leak' }, { operation: 'inventory' }), { status: 'unavailable' })
  }
})

test('a cancelled project query aborts instead of answering', async () => {
  const space = workspace()
  const controller = new AbortController()
  controller.abort()
  const run = tools.createProjectJobRunner({}, async () => space.root)
  await assert.rejects(run({ operation: 'inventory' }, { signal: controller.signal, agent: {} }), { name: 'AbortError' })
})

test('a project query that exceeds its deadline returns unavailable', async () => {
  const space = workspace()
  const script = space.write('slow-bridge.py', 'import time\ntime.sleep(5)\nprint("{}")\n')
  const run = tools.createProjectJobRunner({ bridge: script, timeoutSeconds: 0.05 }, async () => space.root)
  assert.deepEqual(await run({ operation: 'inventory' }, { signal: new AbortController().signal, agent: {} }),
    { status: 'unavailable' })
})

test('a project query cancelled while running aborts', async () => {
  const space = workspace()
  const script = space.write('slow-bridge.py', 'import time\ntime.sleep(5)\nprint("{}")\n')
  const controller = new AbortController()
  const run = tools.createProjectJobRunner({ bridge: script, timeoutSeconds: 30 }, async () => space.root)
  const pending = run({ operation: 'inventory' }, { signal: controller.signal, agent: {} })
  setTimeout(() => controller.abort(), 100)
  await assert.rejects(pending, { name: 'AbortError' })
})

const python = process.env.IAX_PYTHON ?? process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')
const fixture = process.env.IAX_STAGE3_FIXTURE
  ?? resolve(pluginRoot, '..', '..', '..', '..', 'analysis-platform-audit', 'stage3-scenarios-accepted')
const hasFixture = existsSync(join(fixture, 'pinned.json')) && existsSync(join(fixture, 'placements.json'))
const hasPython = existsSync(join(process.env.IAM_PYTHON_PACKAGE_DIR ?? '', 'iam_algorithms', '__init__.py'))
const skipBridge = !hasFixture || !hasPython || !process.env.IAM_NATIVE_DIR
  ? 'needs the stage 3 synthetic fixture, the generated Python package and IAM_NATIVE_DIR'
  : false

test('authorized project queries enforce the pinned workspace descriptor end to end', { skip: skipBridge }, async () => {
  const space = workspace()
  for (const name of ['pinned.json', 'placements.json', 'project.json', 'terrain.iamh', 'stope.iamh', 'orebody.iamh',
    'tunnel.iamh', 'goaf.iamh', 'road.iac', 'building.iaa', 'generic-solid.json', 'survey.iaxp']) {
    writeFileSync(join(space.root, name), readFileSync(join(fixture, name)))
  }
  const authorize = (spec) => {
    mkdirSync(join(space.root, '.iax', 'project-jobs'), { recursive: true })
    writeFileSync(join(space.root, '.iax', 'project-jobs', 'project.json'), JSON.stringify(spec))
  }
  authorize({ schema: 'iax.project-authorization/1', manifest: 'pinned.json', placements: 'placements.json' })
  const platformRoot = resolve(pluginRoot, '..', '..', '..', '..', 'IAX')
  const run = tools.createProjectJobRunner({ python, platformRoot }, async () => space.root, () => true)
  const tool = tools.projectJobTool(run)
  const invoke = async (args) => {
    const result = await tool.execute(args, exec)
    if (result.run_id !== undefined) {
      assert.match(result.run_id, UUID)
      assert.ok(readdirSync(join(space.root, '.iax', 'project-results')).includes(result.run_id))
      assert.ok(existsSync(join(space.root, '.iax', 'project-results', result.run_id, 'report.json')))
    }
    return result
  }
  const inventory = await invoke({ operation: 'inventory' })
  assert.equal(inventory.status, 'complete')
  assert.deepEqual(inventory.documents, {
    building: 'iaa', drawing: 'drawing', goaf: 'iam', orebody: 'iam', road: 'iac', solid: 'modeler',
    stope: 'iam', terrain: 'iam', tunnel: 'iam',
  })
  const revisions = inventory.revisions
  assert.equal(revisions.building, '3')
  assert.equal(revisions.terrain, '2')
  assert.equal(revisions.drawing, '1')
  assert.match(revisions.solid, /^sha256:[0-9a-f]{64}$/)
  const objects = await invoke({ operation: 'objects', document: 'terrain', kind: 'grid_surface' })
  assert.deepEqual(objects.objects, ['terrain'])
  assert.equal(objects.next_offset, null)
  assert.equal(objects.next_cursor, null)
  const firstDrawingPage = await invoke({ operation: 'objects', document: 'drawing', kind: 'entity', limit: 1 })
  assert.equal(firstDrawingPage.objects.length, 1)
  assert.equal(firstDrawingPage.next_offset, null)
  assert.match(firstDrawingPage.next_cursor, /^[A-Za-z0-9_-]+$/)
  const secondDrawingPage = await invoke({ operation: 'objects', document: 'drawing', kind: 'entity', limit: 1,
    cursor: firstDrawingPage.next_cursor })
  assert.equal(secondDrawingPage.objects.length, 1)
  assert.notEqual(secondDrawingPage.objects[0], firstDrawingPage.objects[0])
  assert.equal(secondDrawingPage.next_cursor, null)
  const drawingAttribute = await invoke({ operation: 'attribute', document: 'drawing', kind: 'entity',
    resource: firstDrawingPage.objects[0], revision: revisions.drawing })
  assert.equal(drawingAttribute.status, 'complete')
  assert.ok(['class', 'layer', 'handle'].some(key => key in drawingAttribute.fields))
  const attribute = await invoke({ operation: 'attribute', document: 'building', kind: 'slab',
    resource: 'slab-ground', revision: revisions.building })
  assert.equal(attribute.status, 'complete')
  assert.ok(Object.keys(attribute.fields).includes('area_m2'))
  assert.ok(Object.keys(attribute.fields).every(key => /^[a-z][a-z0-9_]{0,31}$/u.test(key)))

  const building = { document: 'building', kind: 'slab', resource: 'slab-ground', revision: revisions.building }
  const terrain = { document: 'terrain', kind: 'grid_surface', resource: 'terrain', revision: revisions.terrain }
  const tunnel = { document: 'tunnel', kind: 'surface', resource: 'tunnel', revision: revisions.tunnel }
  const road = { document: 'road', kind: 'tin', resource: 'grade', revision: revisions.road }
  const relation = await invoke({ operation: 'relation', left: building, right: terrain })
  assert.equal(relation.status, 'complete')
  assert.equal(relation.relation, 'penetration')
  assert.equal((await invoke({ operation: 'relation', left: tunnel, right: building, tolerance_m: 1.0 })).relation, 'near')
  assert.equal((await invoke({ operation: 'relation', left: tunnel, right: building, tolerance_m: 0.4 })).relation, 'separated')
  const distance = await invoke({ operation: 'distance', left: road, right: building })
  assert.equal(distance.status, 'complete')
  assert.ok(Math.abs(distance.distance_m - 6.0) < 1e-9)
  assert.equal(distance.intersects, false)
  const measure = await invoke({ operation: 'measure', ...building })
  assert.equal(measure.status, 'complete')
  assert.ok(Math.abs(measure.area_m2 - 116.4) < 1e-9 && Math.abs(measure.volume_m3 - 10.8) < 1e-9)
  const stope = { document: 'stope', kind: 'surface', resource: 'pit', revision: revisions.stope }
  const goaf = { document: 'goaf', kind: 'surface', resource: 'goaf', revision: revisions.goaf }
  const section = await invoke({ operation: 'section', references: [terrain, building, stope, goaf],
    origin: [0, 0, 11.5], normal: [0, 0, 1] })
  assert.equal(section.status, 'complete')
  assert.equal(section.has_intersection, true)
  assert.ok(section.segments > 0 && section.closed_loops >= 1 && Math.abs(section.area_m2 - 1650.0) < 1e-3, JSON.stringify(section))
  const change = await invoke({ operation: 'surface-difference', existing: terrain, design: building })
  assert.equal(change.status, 'complete')
  assert.ok(change.cut_volume_m3 > 900 && change.fill_volume_m3 > 1000, JSON.stringify(change))
  assert.ok(Math.abs(change.net_volume_m3 - (change.cut_volume_m3 - change.fill_volume_m3)) < 1e-6)
  assert.ok(change.coverage_ratio > 0.8 && change.coverage_ratio <= 1)
  assert.equal(JSON.stringify([inventory, objects, attribute, distance, measure, section, change]).includes('C:/'), false)
  const { callBridge } = await import(pathToFileURL(join(pluginRoot, 'algorithm-bridge', 'lib', 'python.js')).href)
  const oversized = await callBridge('project-job', ['--workspace', space.root, '--operation', 'inventory',
    '--arguments', JSON.stringify({ operation: 'inventory', padding: 'x'.repeat(20000) }),
    '--run-id', '11111111-1111-4111-8111-111111111111'], { python, platformRoot, allowUnsafeExecution: false })
  assert.deepEqual(oversized.value, { status: 'needs_input' })

  for (const [args, label] of [
    [{ operation: 'relation', left: { ...building, revision: '1' }, right: terrain }, 'stale revision'],
    [{ operation: 'relation', left: { ...building, kind: 'tin' }, right: terrain }, 'unsupported kind'],
    [{ operation: 'distance', left: { ...building, resource: 'absent' }, right: terrain }, 'missing object'],
    [{ operation: 'measure', ...building, revision: '99' }, 'stale measurement revision'],
    [{ operation: 'section', references: [building], origin: [0, 0, 0], normal: [0, 0, 0] }, 'zero section normal'],
    [{ operation: 'surface-difference', existing: terrain, design: building, resolution: 4 }, 'illegal resolution'],
    [{ operation: 'surface-difference', existing: terrain, design: building, resolution: 64, extra: true }, 'extra argument'],
    [{ operation: 'objects', document: 'terrain', kind: 'grid_surface', cursor: 'ZDE' }, 'cursor on offset domain'],
    [{ operation: 'objects', document: 'drawing', kind: 'entity', offset: 0 }, 'offset on cursor domain'],
    [{ operation: 'objects', document: 'drawing', kind: 'entity', cursor: 'bad cursor!' }, 'illegal cursor token'],
  ]) {
    assert.deepEqual(await invoke(args), { status: 'needs_input' }, label)
  }
  authorize({ schema: 'iax.project-authorization/1', manifest: 'pinned.json', placements: 'placements.json',
    documents: ['building'], resources: [{ document: 'building', kind: 'slab', resource: 'slab-ground' }] })
  assert.deepEqual(await invoke({ operation: 'relation', left: building, right: terrain }), { status: 'needs_input' })
  assert.deepEqual(await invoke({ operation: 'section', references: [building, terrain], origin: [0, 0, 11.5], normal: [0, 0, 1] }), { status: 'needs_input' })
  assert.deepEqual(await invoke({ operation: 'surface-difference', existing: terrain, design: building }), { status: 'needs_input' })
  assert.deepEqual((await invoke({ operation: 'inventory' })).documents, { building: 'iaa' })
  authorize({ schema: 'iax.project-authorization/1', manifest: 'project.json', placements: 'placements.json' })
  assert.deepEqual(await invoke({ operation: 'inventory' }), { status: 'needs_input' })
  authorize({ schema: 'iax.project-authorization/1', manifest: '../outside.json' })
  assert.deepEqual(await invoke({ operation: 'inventory' }), { status: 'needs_input' })
})
