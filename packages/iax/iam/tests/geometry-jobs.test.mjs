import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cleanup, loadToolHost, packageRoot, workspace } from './helpers.mjs'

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
