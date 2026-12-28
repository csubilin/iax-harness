import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { cleanup, loadToolHost, packageRoot, pluginRoot, workspace } from './helpers.mjs'

after(cleanup)

const { tools } = await loadToolHost('algorithm-bridge', ['tools'])
const exec = { signal: new AbortController().signal, agent: {} }

test('geometry jobs keep bridge diagnostics out of model results and share the runner with local commands', async () => {
  const space = workspace()
  const script = space.write('test-bridge.py', [
    'import json, sys',
    'assert sys.argv[1:3] == ["geometry-job", "--operation"]',
    'assert sys.argv[3] in ("contour-reconstruction", "mesh-check")',
    'print(json.dumps({"status": "complete", "mesh": "PRIVATE_VERTEX_MARKER"}))',
    'print("PRIVATE_STDERR_MARKER", file=sys.stderr)',
  ].join('\n'))
  const run = tools.createGeometryJobRunner({ bridge: script }, async () => space.root)
  const tool = tools.geometryJobTool(run)
  for (const operation of ['contour-reconstruction', 'mesh-check']) {
    const result = await tool.execute({ operation }, exec)
    assert.equal(result.status, 'complete')
    assert.match(result.run_id, /^[0-9a-f-]{36}$/)
    assert.deepEqual(Object.keys(result).sort(), ['run_id', 'status'])
    assert.doesNotMatch(tool.output.render({}, result)[0].text, /PRIVATE_/)
  }
})

test('protected geometry jobs require the calling workspace', async () => {
  const space = workspace()
  const run = tools.createGeometryJobRunner({ workspace: space.root }, async () => undefined, () => true)
  assert.deepEqual(await run('surface-change-check', exec), { status: 'unavailable' })
})

test('protected geometry jobs reject direct mesh box overlap requests before opening the workspace', async () => {
  let probed = false
  const run = tools.createGeometryJobRunner({}, async () => {
    probed = true
    return undefined
  }, () => true)
  const tool = tools.geometryJobTool(run)
  for (const operation of ['geometry.mesh.box_overlap_volume', 'geometry.mesh.build_box_overlap_index']) {
    assert.deepEqual(await tool.execute({ operation }, exec), { status: 'needs_input' })
    assert.deepEqual(await tool.execute({ operation, boxes: [[0, 0, 0, 1, 1, 1]] }, exec), { status: 'needs_input' })
  }
  assert.equal(probed, false)
})

test('regional resource runner projects only an approved verdict and rejects model-supplied operands', async () => {
  const space = workspace()
  const script = space.write('resource-bridge.py', [
    'import json',
    'print(json.dumps({"status": "complete", "resource_check": "meets_minimum_tonnage", "tonnes": 12345,',
    '                  "depletion": {"remaining": 123.45}, "curve": [{"cutoff": 0.25}], "project": "PRIVATE_MARKER"}))',
  ].join('\n'))
  const tool = tools.geometryJobTool(tools.createGeometryJobRunner({ bridge: script }, async () => space.root, () => true))
  const operation = 'regional-resource-check'
  const result = await tool.execute({ operation }, exec)
  assert.match(result.run_id, /^[0-9a-f-]{36}$/)
  assert.deepEqual(result, { status: 'complete', run_id: result.run_id, resource_check: 'meets_minimum_tonnage' })
  assert.deepEqual(await tool.execute({ operation, cutoffs: [0.25] }, exec), { status: 'needs_input' })
  assert.deepEqual(await tool.execute({ operation, mined_regions: [] }, exec), { status: 'needs_input' })
  assert.deepEqual(await tool.execute({ operation, run_id: result.run_id }, exec), { status: 'needs_input' })
})

test('remaining resource composition refuses a changed project between Python measurements', async () => {
  const space = workspace()
  space.write('probe.iam', 'prepared source')
  space.write('.iax/geometry-jobs/regional-resource-check.json', JSON.stringify({
    input_path: 'probe.iam', project_id: 'probe', project_revision: 1, block_model_id: 'model',
    region_min: [0, 0, 0], region_max: [2, 2, 2], grade_column_id: 'grade', density_t_m3: 2,
    cutoffs: [0], decision_cutoff_index: 0, minimum_tonnes: 1,
    mined_regions: [{ min: [0, 0, 0], max: [1, 1, 1] }],
  }))
  const geometryJobs = join(packageRoot('algorithm-bridge'), 'python')
  const script = space.write('changing-source.py', [
    'import json, sys',
    'from pathlib import Path',
    `sys.path.insert(0, ${JSON.stringify(geometryJobs)})`,
    'from geometry_jobs import run_job',
    'class Engine:',
    '    def invoke(self, algorithm, **args):',
    '        assert algorithm == "mine.block_model.regional_resources"',
    '        assert "mined_regions" not in args',
    '        if args.get("mask_operation") == "intersect":',
    '            Path(args["input_path"]).write_text("new saved source with a different size")',
    '        return {"status": "computed", "total": {}, "curve": [{"tonnes": 12}]}',
    'options = dict(zip(sys.argv[2::2], sys.argv[3::2]))',
    'print(json.dumps(run_job(options["--workspace"], options["--operation"], options["--run-id"], Engine)))',
  ].join('\n'))
  const run = tools.createGeometryJobRunner({ bridge: script }, async () => space.root, () => true)
  const result = await run('regional-resource-check', exec)
  assert.deepEqual(result, { status: 'needs_input', run_id: result.run_id })
  const report = JSON.parse(await readFile(join(space.root, '.iax', 'geometry-results', result.run_id, 'report.json'), 'utf8'))
  assert.match(report.measurement.reason, /saved project changed/)
  assert.equal('depletion' in report.measurement, false)
})

const platform = process.env.IAX_PLATFORM_ROOT ?? resolve(pluginRoot, '..', '..', '..', '..', 'IAX')
const pythonHost = join(platform, 'IAX', 'IAM', 'Host', 'Python')
const native = process.env.IAM_C_LIBRARY ?? [
  'build/exe/win-native/IamC.dll', 'build/lib/linux-native/libIamC.so', 'build/lib/macos-native/libIamC.dylib',
].map(path => join(platform, path)).find(existsSync)

const python = process.env.IAX_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')
const noPlatform = native === undefined ? 'needs the native IamC build' : false

test('regional resource job measures partial leaves and keeps the cutoff curve local', { skip: noPlatform }, async () => {
  const space = workspace()
  const point = (x, y, z) => ({ x, y, z })
  const project = {
    id: 'private-project', name: 'Resource test', project_reference: 'Local model axes',
    frame: { id: 'private-frame', vertical_datum: 'MSL', located: true, metres_per_unit: 2,
      origin_metres: point(100, 200, 300), yaw_degrees: 35 },
    fields: [{ id: 'grade', name: 'Grade', type: 0, unit: '%' }, { id: 'density', name: 'Density', type: 0, unit: 't/m3' }],
    regular_block_models: [{ id: 'private-blocks', name: 'Blocks', origin: point(10, 20, 30), block_size: point(2, 1, 1),
      count_x: 2, count_y: 1, count_z: 1, field_ids: ['grade', 'density'] }],
    elements: [{ id: 'element', name: 'Orebody', geometry_ids: ['private-blocks'] }],
    attribute_columns: [
      { id: 'private-grade', element_id: 'element', geometry_id: 'private-blocks', field_id: 'grade', location: 4,
        payload: { float64s: [1, 2], validity: [3] } },
      { id: 'private-density', element_id: 'element', geometry_id: 'private-blocks', field_id: 'density', location: 4,
        payload: { float64s: [2, 3], validity: [3] } },
    ],
  }
  const fixture = space.write('resource-fixture.py', [
    'import iam, json, sys',
    'from pathlib import Path',
    'root = Path(sys.argv[1])',
    'payload = json.loads((root / "resource-fixture.json").read_text())',
    'with iam.new(payload) as port:',
    '    port.save(root / "resource.iam")',
    '    print(port.revision)',
    'payload["attribute_columns"][1]["payload"]["validity"] = [1]',
    'with iam.new(payload) as port:',
    '    port.save(root / "resource-missing.iam")',
  ].join('\n'))
  space.write('resource-fixture.json', JSON.stringify(project))
  const setup = spawnSync(python, [fixture, space.root], {
    encoding: 'utf8', env: { ...process.env, IAM_C_LIBRARY: native, PYTHONPATH: [pythonHost, process.env.PYTHONPATH].filter(Boolean).join(delimiter) },
  })
  assert.equal(setup.status, 0, setup.error?.message ?? setup.stderr)
  const revision = Number(setup.stdout.trim())
  assert.ok(Number.isSafeInteger(revision))
  const tool = tools.geometryJobTool(tools.createGeometryJobRunner({ platformRoot: platform, python }, async () => space.root, () => true))
  const operation = 'regional-resource-check'
  const manifest = { input_path: 'resource.iam', project_id: project.id, project_revision: revision, block_model_id: 'private-blocks',
    region_min: [0.5, 0, 0], region_max: [2.5, 1, 1], grade_column_id: 'private-grade', density_column_id: 'private-density',
    cutoffs: [0, 2, 3], decision_cutoff_index: 1, minimum_tonnes: 12 }
  async function run(overrides, expected) {
    space.write(`.iax/geometry-jobs/${operation}.json`, JSON.stringify({ ...manifest, ...overrides }))
    const result = await tool.execute({ operation }, exec)
    assert.match(result.run_id, /^[0-9a-f-]{36}$/)
    const report = JSON.parse(await readFile(join(space.root, '.iax', 'geometry-results', result.run_id, 'report.json'), 'utf8'))
    assert.deepEqual(result, { ...expected, run_id: result.run_id }, JSON.stringify(report))
    return report.measurement
  }
  const report = await run({}, { status: 'complete', resource_check: 'meets_minimum_tonnage' })
  const { mean_grade_fraction: grade, ...total } = report.total
  assert.deepEqual(total, { volume_m3: 16, tonnes: 36, metal_tonnes: 0.48 })
  assert.ok(Math.abs(grade - 0.48 / 36) < 1e-15)
  assert.deepEqual(report.curve[1], { cutoff: 2, volume_m3: 4, tonnes: 12, metal_tonnes: 0.24, mean_grade_fraction: 0.02 })
  assert.deepEqual(report.curve[2], { cutoff: 3, volume_m3: 0, tonnes: 0, metal_tonnes: 0, mean_grade_fraction: null })
  await run({ minimum_tonnes: 13 }, { status: 'findings', resource_check: 'below_minimum_tonnage' })
  const stale = await run({ project_revision: revision + 1 }, { status: 'needs_input' })
  assert.match(stale.reason, /revision/)
  const missing = await run({ input_path: 'resource-missing.iam' }, { status: 'needs_input' })
  assert.match(missing.reason, /missing density/)
  assert.equal('total' in missing, false)
  const mined = [
    { min: [1, 0, 0], max: [2.25, 1, 1] },
    { min: [1.5, 0, 0], max: [2.375, 0.5, 1] },
  ]
  const after = await run({ mined_regions: mined, minimum_tonnes: 5 }, { status: 'findings', resource_check: 'below_minimum_tonnage' })
  assert.deepEqual(after.total, report.total)
  assert.equal(after.depletion.mined.total.volume_m3, 10.5)
  assert.equal(after.depletion.mined.total.tonnes, 23.5)
  assert.equal(after.depletion.remaining.total.volume_m3, 5.5)
  assert.equal(after.depletion.remaining.total.tonnes, 12.5)
  assert.equal(after.depletion.remaining.curve[1].tonnes, 4.5)
  const reordered = await run({ mined_regions: [mined[1], mined[0], mined[1]], minimum_tonnes: 4.5 },
    { status: 'complete', resource_check: 'meets_minimum_tonnage' })
  assert.deepEqual(reordered.depletion, after.depletion)
  const fullyMined = await run({ mined_regions: [{ min: manifest.region_min, max: manifest.region_max }] },
    { status: 'findings', resource_check: 'below_minimum_tonnage' })
  assert.deepEqual(fullyMined.depletion.remaining.total, { volume_m3: 0, tonnes: 0, metal_tonnes: 0, mean_grade_fraction: null })
  await run({ mined_regions: [{ min: [1, 0, 0], max: [1, 1, 1] }] }, { status: 'needs_input' })
})

function saveTestSurfaces(space, { metresPerUnit = 1, yaw = 0, earthwork = false } = {}) {
  const fixture = space.write('fixture.py', [
    'import iam, sys',
    'from pathlib import Path',
    'path = Path(sys.argv[1])',
    'payload = {"id": "project", "name": "Project", "project_reference": "Local test grid",',
    '           "frame": {"id": "frame", "vertical_datum": "MSL", "located": True,',
    `           "metres_per_unit": ${metresPerUnit}, "yaw_degrees": ${yaw}, "origin_metres": {"x": 0, "y": 0, "z": 0}},`,
    '           "polylines_3d": [{"id": "private-route", "name": "Route", "closed": False,',
    '                             "vertices": [{"x": x, "y": 0, "z": 0} for x in (0, 5, 10)]}],',
    '           "point_sets": [{"id": "private-near", "name": "Near", "points": [{"x": 2.5, "y": .001, "z": 0}]},',
    '                          {"id": "private-far", "name": "Far", "points": [{"x": 2.5, "y": 2, "z": 0}]}],',
    '           "elements": [{"id": "surfaces", "name": "Surfaces"},',
    '                        {"id": "route", "name": "Route", "geometry_ids": ["private-route", "private-near", "private-far"]}]}',
    'with iam.new(payload) as port:',
    '    for name, z, triangles in [("private-before", 2, [(0, 1, 2), (0, 2, 3)]),',
    '                               ("private-after", 0, [(0, 1, 2), (0, 2, 3)]),',
    '                               ("private-partial", 0, [(0, 1, 2)])]:',
    '        points = [(0., 0., z), (10., 0., z), (10., 10., z), (0., 10., z)]',
    '        port.put_surface_stream(name, name, points, triangles)',
    '        port.attach("surfaces", name)',
    '    port.put_surface_stream("private-crossing", "Crossing", [(2., 2., -1.), (2., 2., 1.), (2., 4., 1.)], [(0, 1, 2)])',
    '    port.attach("surfaces", "private-crossing")',
    ...(earthwork ? [
      '    layers = {"private-slope": [(0., 0., 0.), (10., 0., 4.), (10., 10., 4.), (0., 10., 0.)],',
      '              "private-disjoint": [(12., 0., 0.), (22., 0., 0.), (22., 10., 0.), (12., 10., 0.)],',
      '              "private-stacked": [(0., 0., 0.), (10., 0., 0.), (10., 10., 0.),',
      '                                  (0., 0., 1.), (10., 0., 1.), (10., 10., 1.)]}',
      '    for name, points in layers.items():',
      '        triangles = [(0, 1, 2), (3, 4, 5)] if name == "private-stacked" else [(0, 1, 3), (1, 2, 3)]',
      '        port.put_surface_stream(name, name, points, triangles)',
      '        port.attach("surfaces", name)',
    ] : []),
    '    port.commit()',
    '    port.save(path)',
    ...(earthwork ? ['    port.save(path.with_suffix(".iamh"))'] : []),
    'with iam.open(path) as port:',
    '    print(port.revision)',
  ].join('\n'))
  const project = join(space.root, 'private-project.iam')
  const setup = spawnSync(python, [fixture, project], {
    encoding: 'utf8', env: { ...process.env, IAM_C_LIBRARY: native, PYTHONPATH: [pythonHost, process.env.PYTHONPATH].filter(Boolean).join(delimiter) },
  })
  assert.equal(setup.status, 0, setup.error?.message ?? setup.stderr)
  const revision = Number(setup.stdout.trim())
  assert.ok(Number.isSafeInteger(revision))
  return revision
}

test('surface-change decisions use the saved IAM revision and keep values in local reports', { skip: noPlatform }, async () => {
  const space = workspace()
  const revision = saveTestSurfaces(space)
  const tool = tools.geometryJobTool(tools.createGeometryJobRunner({ platformRoot: platform, python }, async () => space.root, () => true))
  const manifest = {
    input_path: 'private-project.iam', project_id: 'project', project_revision: revision, from_id: 'private-before', to_id: 'private-after',
    max_cut_m3: 199.9999999, max_fill_m3: 0, minimum_coverage_ratio: 0.9, resolution: 16,
  }
  async function execute(overrides, expected) {
    space.write('.iax/geometry-jobs/surface-change-check.json', JSON.stringify({ ...manifest, ...overrides }))
    const args = { operation: 'surface-change-check' }
    const result = await tool.execute(args, exec)
    assert.match(result.run_id, /^[0-9a-f-]{36}$/)
    assert.deepEqual(JSON.parse(tool.output.render(args, result)[0].text), { ...expected, run_id: result.run_id })
    return JSON.parse(await readFile(join(space.root, '.iax', 'geometry-results', result.run_id, 'report.json'), 'utf8'))
  }
  const report = await execute({}, { status: 'findings', surface_change: 'cut_exceeds_limit' })
  assert.equal(report.measurement.metrics.cut_volume, 200)
  assert.equal(report.measurement.context.quality.approximate, true)
  assert.equal(report.request.from_id, 'private-before')
  await execute({ max_cut_m3: 200 }, { status: 'complete', surface_change: 'within_limits' })
  await execute({ from_id: 'private-after', to_id: 'private-before' }, { status: 'findings', surface_change: 'fill_exceeds_limit' })
  await execute({ to_id: 'private-partial' }, { status: 'partial', surface_change: 'insufficient_coverage' })
  const stale = await execute({ project_revision: revision + 1 }, { status: 'needs_input' })
  assert.match(stale.message, /revision/)
  const wrongProject = await execute({ project_id: 'another-project' }, { status: 'needs_input' })
  assert.match(wrongProject.message, /project ID/)
})

test('exact TIN surface change integrates signed depths and reports union coverage locally', { skip: noPlatform }, async () => {
  const space = workspace()
  const revision = saveTestSurfaces(space, { metresPerUnit: 2, yaw: 31, earthwork: true })
  const runner = tools.createGeometryJobRunner({ platformRoot: platform, python }, async () => space.root, () => true)
  const tool = tools.geometryJobTool(runner)
  const manifest = {
    input_path: 'private-project.iam', project_id: 'project', project_revision: revision,
    from_id: 'private-before', to_id: 'private-slope', method: 'exact-tin',
    max_cut_m3: 399, max_fill_m3: 399, minimum_coverage_ratio: 1,
  }
  const args = { operation: 'surface-change-check' }
  async function run(overrides, expected) {
    space.write('.iax/geometry-jobs/surface-change-check.json', JSON.stringify({ ...manifest, ...overrides }))
    const result = await tool.execute(args, exec)
    assert.match(result.run_id, /^[0-9a-f-]{36}$/)
    const report = JSON.parse(await readFile(join(space.root, '.iax', 'geometry-results', result.run_id, 'report.json'), 'utf8'))
    assert.deepEqual(JSON.parse(tool.output.render(args, result)[0].text), { ...expected, run_id: result.run_id }, JSON.stringify(report))
    return report
  }
  const report = await run({}, { status: 'findings', surface_change: 'both_exceed_limits' })
  const { 'model-corpus': { corpusAllowed } } = await loadToolHost('views', ['model-corpus'])
  assert.equal(corpusAllowed(report.measurement), true)
  assert.deepEqual(report.measurement.metrics, {
    overlap_area: 400, existing_only_area: 0, design_only_area: 0, cut_area: 200, fill_area: 200,
    cut_volume: 400, fill_volume: 400, net_volume: 0, coverage_ratio: 1,
  })
  assert.equal(report.measurement.context.quality.method, 'exact_tin_overlay')
  assert.equal(report.measurement.context.quality.approximate, false)
  const chunked = await run({ input_path: 'private-project.iamh' }, { status: 'findings', surface_change: 'both_exceed_limits' })
  assert.deepEqual(chunked.measurement.metrics, report.measurement.metrics)
  await run({ max_cut_m3: 400, max_fill_m3: 400 }, { status: 'complete', surface_change: 'within_limits' })
  const partial = await run({ to_id: 'private-partial' }, { status: 'partial', surface_change: 'insufficient_coverage' })
  assert.equal(partial.measurement.metrics.coverage_ratio, 0.5)
  assert.equal(partial.measurement.metrics.existing_only_area, 200)
  assert.equal(partial.measurement.metrics.cut_volume, 800)
  const disjoint = await run({ to_id: 'private-disjoint' }, { status: 'partial', surface_change: 'insufficient_coverage' })
  assert.equal(disjoint.measurement.metrics.coverage_ratio, 0)
  assert.equal(disjoint.measurement.metrics.existing_only_area, 400)
  assert.equal(disjoint.measurement.metrics.design_only_area, 400)
  const folded = await run({ to_id: 'private-stacked' }, { status: 'needs_input' })
  assert.match(folded.message, /Overlapping XY triangles/)
  const vertical = await run({ to_id: 'private-crossing' }, { status: 'needs_input' })
  assert.match(vertical.message, /nondegenerate triangles in XY/)
  const stale = await run({ project_revision: revision + 1 }, { status: 'needs_input' })
  assert.match(stale.message, /revision/)
  const resolution = await run({ resolution: 16 }, { status: 'needs_input' })
  assert.match(resolution.message, /Resolution applies to the sampled method/)
  assert.deepEqual(await tool.execute({ ...args, method: 'sampled' }, exec), { status: 'needs_input' })
})

test('spatial collisions retain native evidence and scope the model drill-down to the calling workspace and Session', {
  skip: noPlatform,
}, async () => {
  const space = workspace()
  const revision = saveTestSurfaces(space)
  const jobPath = '.iax/geometry-jobs/spatial-collision-check.json'
  const job = {
    input_path: 'private-project.iam', project_id: 'project', project_revision: revision,
    left: ['private-after'], right: ['private-crossing'], geometry_kind: 'surface_mesh', space: 'xyz', tolerance_m: 0,
  }
  let currentWorkspace = space.root
  const tool = tools.geometryJobTool(tools.createGeometryJobRunner({ platformRoot: platform, python }, async () => currentWorkspace, () => true))
  const start = { operation: 'spatial-collision-check' }
  space.write(jobPath, JSON.stringify(job))
  const run = await tool.execute(start, exec)
  const read = { operation: 'spatial-findings', run_id: run.run_id }
  const report = JSON.parse(await readFile(join(space.root, '.iax', 'geometry-results', run.run_id, 'report.json'), 'utf8'))
  assert.deepEqual(run, { status: 'findings', run_id: run.run_id, collision_check: 'issues_found' }, JSON.stringify(report.message))
  assert.equal(report.analysis.summary.algorithm, 'iam.spatial.collisions')
  assert.equal(report.request.project_revision, revision)
  assert.equal(report.analysis.detail.pairs.length, 1)
  // The cached drill-down is independent of the prepared job and can be replayed without running the bridge.
  space.write(jobPath, 'invalid manifest')
  const drill = await tool.execute(read, exec)
  const evidenceRef = Object.keys(report.evidence)[0]
  assert.match(evidenceRef, /^[a-f0-9]{32}$/)
  assert.deepEqual(drill, {
    status: 'findings', run_id: run.run_id, spatial_findings: [{ category: 'penetration', evidence_ref: evidenceRef }],
  })
  assert.deepEqual(report.evidence[evidenceRef], report.analysis.detail.pairs[0])
  assert.match(JSON.stringify(report.evidence[evidenceRef]), /private-crossing|private-after/)
  assert.ok(report.evidence[evidenceRef].surface_intersections.length > 0)
  for (const result of [run, drill]) assert.doesNotMatch(tool.output.render({}, result)[0].text, /private-|vertices|tolerance|revision/)

  assert.deepEqual(await tool.execute(read, { ...exec, agent: {} }), { status: 'unavailable' })
  currentWorkspace = workspace().root
  assert.deepEqual(await tool.execute(read, exec), { status: 'unavailable' })
  currentWorkspace = space.root

  space.write(jobPath, JSON.stringify({ ...job, right: ['private-before'] }))
  const clear = await tool.execute(start, exec)
  assert.deepEqual(clear, { status: 'complete', run_id: clear.run_id, collision_check: 'no_issues' })
  assert.deepEqual(await tool.execute({ ...read, run_id: clear.run_id }, exec), {
    status: 'complete', run_id: clear.run_id, spatial_findings: [],
  })
  space.write(jobPath, JSON.stringify({ ...job, geometry_kind: 'solid_mesh' }))
  const partial = await tool.execute(start, exec)
  assert.deepEqual(partial, { status: 'partial', run_id: partial.run_id, collision_check: 'undetermined' })

  space.write(jobPath, JSON.stringify({ ...job, project_revision: revision + 1 }))
  const stale = await tool.execute(start, exec)
  assert.deepEqual(stale, { status: 'needs_input', run_id: stale.run_id })
  assert.deepEqual(await tool.execute({ ...read, run_id: stale.run_id }, exec), { status: 'unavailable' })
})

test('continuous clearance finds inter-station conflicts and withholds any pass when coverage is incomplete', {
  skip: noPlatform,
}, async () => {
  const space = workspace()
  const jobPath = '.iax/geometry-jobs/spatial-clearance-check.json'
  const job = {
    input_path: 'private-project.iam', project_id: 'project', project_revision: saveTestSurfaces(space),
    centerline_id: 'private-route', obstacle_point_set_id: 'private-near', coverage: [true, true],
    clearance_m: 0.01, tolerance_m: 0, station_error_m: 0.00001,
  }
  const tool = tools.geometryJobTool(tools.createGeometryJobRunner({ platformRoot: platform, python }, async () => space.root, () => true))
  async function execute(overrides, expected) {
    space.write(jobPath, JSON.stringify({ ...job, ...overrides }))
    const run = await tool.execute({ operation: 'spatial-clearance-check' }, exec)
    assert.match(run.run_id, /^[a-f0-9-]{36}$/)
    const report = JSON.parse(await readFile(join(space.root, '.iax', 'geometry-results', run.run_id, 'report.json'), 'utf8'))
    assert.deepEqual(run, { ...expected, run_id: run.run_id }, JSON.stringify(report.message))
    assert.doesNotMatch(JSON.stringify(run), /private-|station|vertices/)
    return { run, report }
  }
  const { run, report } = await execute({}, { status: 'findings', clearance_check: 'conflict' })
  assert.equal(report.analysis.summary.algorithm, 'iam.spatial.clearance')
  assert.equal(report.analysis.detail.worst_nominal.obstacle, 'obstacle:0')
  assert.deepEqual(report.analysis.detail.worst_nominal.station_bounds_m, [2.5, 2.5])
  assert.equal(report.request.obstacle_point_set_id, 'private-near')
  const evidenceRef = Object.keys(report.evidence)[0]
  assert.deepEqual(await tool.execute({ operation: 'spatial-findings', run_id: run.run_id }, exec), {
    status: 'findings', run_id: run.run_id, spatial_findings: [{ category: 'conflict_interval', evidence_ref: evidenceRef }],
  })
  await execute({ clearance_m: 0.001, tolerance_m: 0.0001 }, { status: 'findings', clearance_check: 'critical' })
  await execute({ obstacle_point_set_id: 'private-far' }, { status: 'complete', clearance_check: 'meets_clearance' })
  const gap = await execute({ obstacle_point_set_id: 'private-far', coverage: [true, false] }, {
    status: 'partial', clearance_check: 'undetermined',
  })
  assert.equal(gap.report.analysis.summary.reason, 'data_gap')
  const wrongCoverage = await execute({ coverage: [true] }, { status: 'needs_input' })
  assert.match(wrongCoverage.report.message, /coverage flags/)
})

test('a geometry job refuses an outside source and writes the reason only to the local report', async () => {
  const space = workspace()
  const other = workspace()
  const mesh = other.write('outside.mesh', 'PRIVATE_MESH')
  space.write('.iax/geometry-jobs/mesh-check.json', JSON.stringify({ meshes: [mesh] }))
  const run = tools.createGeometryJobRunner({}, async () => space.root)
  const answer = await run('mesh-check', exec)
  assert.equal(answer.status, 'needs_input')
  const report = JSON.parse(await readFile(join(space.root, '.iax', 'geometry-results', answer.run_id, 'report.json'), 'utf8'))
  assert.match(report.message, /workspace-relative/)
  assert.doesNotMatch(JSON.stringify(answer), /outside\.mesh|PRIVATE_MESH/)
})

test('a failed contour verifies before publishing any model in the run directory', async () => {
  const space = workspace()
  const id = '00000000-0000-4000-8000-000000000001'
  space.write('.iax/geometry-jobs/contour-reconstruction.json', JSON.stringify({
    sections: [], coordinate_frame: 'synthetic', length_unit: 'm', unit_to_meters: 1,
  }))
  const script = space.write('unverified-model.py', [
    'import sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'from geometry_jobs import run_job',
    'class Engine:',
    '    def invoke(self, algorithm, output_path, diagnostics_path, **inputs):',
    '        output = Path(output_path)',
    '        assert not (output.parent.parent / sys.argv[3]).exists()',
    '        output.write_bytes(b"unverified geometry")',
    '        Path(diagnostics_path).write_text("unverified diagnostics", encoding="utf-8")',
    '        raise RuntimeError("native verification failed")',
    'assert run_job(sys.argv[2], "contour-reconstruction", sys.argv[3], Engine) == {"status": "failed"}',
  ].join('\n'))
  const run = spawnSync('python', [script, join(packageRoot('algorithm-bridge'), 'python'), space.root, id], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.error?.message ?? run.stderr)
  const results = join(space.root, '.iax', 'geometry-results')
  assert.deepEqual(await readdir(results), [id])
  assert.deepEqual(await readdir(join(results, id)), ['report.json'])
  assert.deepEqual(JSON.parse(await readFile(join(results, id, 'report.json'), 'utf8')), {
    status: 'failed', message: 'native verification failed',
  })
})
