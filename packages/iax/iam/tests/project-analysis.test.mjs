import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { fakeTools, loadToolHost, mkdtemp, pluginRoot, sharedRoot } from './helpers.mjs'

const python = process.env.IAX_PYTHON ?? process.env.PYTHON
  ?? (process.platform === 'win32' ? 'python' : 'python3')
const available = spawnSync(python, ['-V'], { encoding: 'utf8' }).status === 0
const skip = !available && `no Python interpreter (${python})`
const bridge = join(pluginRoot, 'algorithm-bridge', 'python', 'bridge.py')
const corpus = await import(pathToFileURL(join(sharedRoot, 'lib', 'model-corpus.js')).href)

test('the corpus contract admits a bounded result envelope and rejects raw data in it', () => {
  const base = {
    schema: 'iax.model-corpus/1',
    source: { kind: 'tool', id: 'iam_project_query' },
    summary: 'Bounded local result.',
  }
  const context = {
    algorithm: 'iam_project_query',
    parameters: { mode: 'elements', kind: 'feature', limit: 20 },
    crs: { epsg: 32650, located: true, metres_per_unit: 1 },
    units: { length: 'm' },
    coverage: { scanned: 10, matched: 4, complete: true },
    quality: { deterministic: true },
    result_id: '0123456789abcdef',
    project_revision: 7,
    coordinate_frame: 'Test frame',
  }
  assert.equal(corpus.corpusAllowed({ ...base, context }), true)
  assert.equal(corpus.corpusAllowed({ ...base, context: { algorithm: 'x', vertices: [[1, 2, 3]] } }), false)
  assert.equal(corpus.corpusAllowed({ ...base, context: { algorithm: 'x', parameters: { bbox: [1, 2, 3] } } }), false)
  assert.equal(corpus.corpusAllowed({ ...base, context: { algorithm: 'x'.repeat(201) } }), false)
  assert.equal(corpus.corpusAllowed({ ...base, context: { project_revision: true } }), false)
})

test('project query, result drill-down and object measurements stay corpus-first', { skip }, () => {
  const workspace = mkdtemp('p0-project-analysis-')
  const script = [
    'import importlib.util, json, os, sys, types',
    'from pathlib import Path',
    'from types import SimpleNamespace',
    'class IamError(Exception): pass',
    'abi = SimpleNamespace(ELEMENT_FEATURE=1, ELEMENT_SURFACE=2, ELEMENT_GRID_SURFACE=3,',
    '    ELEMENT_POLYLINE_3D=4, ELEMENT_LINE_SET=5, ELEMENT_POINT_SET=6, ELEMENT_NETWORK=7,',
    '    ELEMENT_BLOCK_MODEL=8, ELEMENT_CROSS_SECTION=9, ELEMENT_COMPOSITE=10,',
    '    ELEMENT_FIELD=11, ELEMENT_ATTRIBUTE=12, ELEMENT_METADATA=2, FRAME_VERTICAL_DATUM=1,',
    '    RESOURCE_GRID_SURFACE=7, RESOURCE_POLYLINE_3D=6, RESOURCE_LINE_NETWORK=16,',
    '    RESOURCE_BLOCK_MODEL=8, RESOURCE_COMPOSITE=17)',
    'SURFACE_VERTICES = [(0, 0, 10), (10, 0, 10), (10, 10, 10), (0, 10, 10)]',
    'SURFACE_TRIANGLES = [(0, 1, 2), (0, 2, 3)]',
    'class Port:',
    '    coordinate_frame = "Test frame"',
    '    revision = 7',
    '    project_id = "project-1"',
    '    def __enter__(self): return self',
    '    def __exit__(self, *args): return False',
    '    def coordinate_frame_info(self): return SimpleNamespace(epsg=32650, located=1, metres_per_unit=1.0)',
    '    def coordinate_frame_string(self, kind): return "Test datum"',
    '    def ids(self, element_type):',
    '        return {',
    '            abi.ELEMENT_FEATURE: ["f1", "f2", "f3"],',
    '            abi.ELEMENT_SURFACE: ["s1"],',
    '            abi.ELEMENT_GRID_SURFACE: ["g1"],',
    '            abi.ELEMENT_POLYLINE_3D: ["p1", "p2"],',
    '            abi.ELEMENT_LINE_SET: ["ls1"],',
    '            abi.ELEMENT_POINT_SET: ["ps1"],',
    '            abi.ELEMENT_BLOCK_MODEL: ["bm1"],',
    '            abi.ELEMENT_FIELD: ["grade", "lit"],',
    '            abi.ELEMENT_ATTRIBUTE: ["c1", "c2", "c3", "c4", "c5", "c6"],',
    '        }.get(element_type, [])',
    '    def element_strings(self, element_type, kind=None):',
    '        if element_type == abi.ELEMENT_FEATURE:',
    '            if kind == abi.ELEMENT_METADATA:',
    '                return [json.dumps({"layer": "A", "tag": "ore"}),',
    '                        json.dumps({"layer": "B", "tag": "road"}),',
    '                        json.dumps({"layer": "A", "tag": "orebody"})]',
    '            return ["Road A", "Road B", "Ore body"]',
    '        return [""] * len(self.ids(element_type))',
    '    def element_name(self, element_id):',
    '        return {"f1": "Road A", "f2": "Road B", "f3": "Ore body"}.get(element_id, "")',
    '    def element_geometry_ids(self, feature_id):',
    '        return {"f1": ["p1"], "f2": ["p2"], "f3": ["s1"]}[feature_id]',
    '    def read_points(self, element_type, element_id, project_coordinates=True):',
    '        if element_type == abi.ELEMENT_POLYLINE_3D:',
    '            return {"p1": [(0, 0, 0), (10, 0, 0)], "p2": [(0, 5, 0), (10, 5, 0)]}[element_id]',
    '        if element_type == abi.ELEMENT_POINT_SET:',
    '            return [(2, 2, 2)]',
    '        if element_type == abi.ELEMENT_SURFACE:',
    '            return SURFACE_VERTICES',
    '        if element_type == abi.ELEMENT_LINE_SET:',
    '            return [(0, 0, 0), (1, 0, 0)]',
    '        return []',
    '    def resource(self, resource_type, resource_id):',
    '        if resource_type == abi.RESOURCE_GRID_SURFACE:',
    '            return {"origin": {"x": 0, "y": 0, "z": 0}, "spacing_x": 1.0, "spacing_y": 1.0,',
    '                    "width": 2, "height": 2, "elevations": [5, 5, 5, 5]}',
    '        if resource_type == abi.RESOURCE_POLYLINE_3D:',
    '            return {"id": resource_id, "vertices": [], "closed": False}',
    '        if resource_type == abi.RESOURCE_BLOCK_MODEL:',
    '            return {"origin": {"x": 0, "y": 0, "z": 0}, "block_size": {"x": 2, "y": 2, "z": 2},',
    '                    "count_x": 1, "count_y": 1, "count_z": 1}',
    '        return {}',
    '    def line_set_segments(self, geometry_id): return []',
    '    def surface_vertices_page(self, geometry_id, offset, count, project_coordinates=True):',
    '        return SURFACE_VERTICES[offset:offset + count], len(SURFACE_VERTICES)',
    '    def surface_triangles_page(self, geometry_id, offset, count):',
    '        return SURFACE_TRIANGLES[offset:offset + count], len(SURFACE_TRIANGLES)',
    '    def field(self, field_id):',
    '        return {',
    '            "grade": {"id": "grade", "name": "Grade", "unit": "%", "description": "",',
    '                      "value_type": "float32", "numeric": True},',
    '            "lit": {"id": "lit", "name": "Lithology", "unit": "", "description": "",',
    '                    "value_type": "text", "numeric": False},',
    '        }[field_id]',
    '    COLUMNS = {',
    '        "c1": ("grade", "f1", [1.5]),',
    '        "c2": ("grade", "f2", [2.5]),',
    '        "c3": ("grade", "bm1", [1.0, 2.0, 3.0, None, 4.0]),',
    '        "c4": ("lit", "f1", ["ore"]),',
    '        "c5": ("lit", "f2", ["waste"]),',
    '        "c6": ("lit", "f3", ["ore"]),',
    '    }',
    '    def attribute_field_id(self, column_id): return self.COLUMNS[column_id][0]',
    '    def attribute_element_id(self, column_id): return self.COLUMNS[column_id][1]',
    '    def attribute_values(self, column_id): return list(self.COLUMNS[column_id][2])',
    '    def attribute_info(self, column_id):',
    '        return SimpleNamespace(value_count=len(self.COLUMNS[column_id][2]), location=0)',
    'fake_iam = types.ModuleType("iam")',
    'fake_iam._abi = abi',
    'fake_iam.IamError = IamError',
    'fake_iam.open = lambda project: Port()',
    'sys.modules["iam"] = fake_iam',
    `spec = importlib.util.spec_from_file_location("bridge_p0", ${JSON.stringify(bridge)})`,
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'workspace = os.environ["P0_WORKSPACE"]',
    'def call(handler, **options): return handler(SimpleNamespace(**options))',
    'def query(request):',
    '    return call(module.verb_project_query, project="fake.iam", workspace=workspace, arguments=json.dumps(request))',
    'def measure(request):',
    '    return call(module.verb_geometry_measure, project="fake.iam", workspace=workspace, arguments=json.dumps(request))',
    'def result_query(request):',
    '    return call(module.verb_result_query, workspace=workspace, arguments=json.dumps(request))',
    'output = {}',
    'overview = query({"mode": "overview"})',
    'assert overview["ok"] is True, overview',
    'corpus = overview["corpus"]',
    'assert corpus["metrics"]["counts"]["feature"] == 3',
    'assert corpus["metrics"]["counts"]["block_model"] == 1',
    'assert corpus["metrics"]["field_count"] == 2',
    'context = corpus["context"]',
    'assert context["algorithm"] == "iam_project_query"',
    'assert context["coordinate_frame"] == "Test frame"',
    'assert context["project_revision"] == 7',
    'assert context["crs"]["epsg"] == 32650',
    'assert context["units"] == {"length": "m"}',
    'result_id = context["result_id"]',
    'assert Path(workspace, ".iax", "results", result_id + ".json").is_file()',
    'assert corpus["artifacts"][0] == {"id": result_id, "role": "result"}',
    'output["overview"] = corpus',
    'elements = query({"mode": "elements", "kind": "feature", "name_contains": "road", "limit": 1})',
    'assert elements["ok"] is True, elements',
    'corpus = elements["corpus"]',
    'assert corpus["metrics"]["matched"] == 2',
    'assert corpus["metrics"]["returned"] == 1',
    'assert corpus["metrics"]["next_offset"] == 1',
    'assert corpus["findings"][0]["id"] == "f1"',
    'elements_id = corpus["context"]["result_id"]',
    'output["elements"] = corpus',
    'by_metadata = query({"mode": "elements", "metadata_contains": "ore", "limit": 10})',
    'assert by_metadata["corpus"]["metrics"]["matched"] == 2, by_metadata',
    'assert [row["id"] for row in by_metadata["corpus"]["findings"]] == ["f1", "f3"]',
    'by_field = query({"mode": "elements", "field": "Grade", "field_min": 2, "limit": 10})',
    'assert by_field["corpus"]["metrics"]["matched"] == 1, by_field',
    'assert by_field["corpus"]["findings"][0]["id"] == "f2"',
    'by_equals = query({"mode": "elements", "field": "lit", "field_equals": "ore", "limit": 10})',
    'assert by_equals["corpus"]["metrics"]["matched"] == 2, by_equals',
    'by_bbox = query({"mode": "elements", "bbox": [4, 4, -1, 6, 6, 20], "limit": 10})',
    'assert by_bbox["corpus"]["metrics"]["matched"] == 2, by_bbox',
    'assert [row["id"] for row in by_bbox["corpus"]["findings"]] == ["f2", "f3"]',
    'assert by_bbox["corpus"]["context"]["quality"]["approximate"] is True',
    'by_sphere = query({"mode": "elements", "sphere": {"center": [5, 0, 0], "radius": 1}, "limit": 10})',
    'assert by_sphere["corpus"]["metrics"]["matched"] == 1, by_sphere',
    'assert by_sphere["corpus"]["findings"][0]["id"] == "f1"',
    'profile = query({"mode": "profile", "field": "Grade"})',
    'assert profile["ok"] is True, profile',
    'corpus = profile["corpus"]',
    'assert corpus["metrics"]["columns"] == 3',
    'assert corpus["metrics"]["numeric_count"] == 6',
    'assert corpus["metrics"]["null_count"] == 1',
    'assert corpus["metrics"]["min"] == 1.0',
    'assert corpus["metrics"]["max"] == 4.0',
    'assert corpus["metrics"]["mean"] == 2.333333',
    'assert corpus["context"]["units"] == {"field": "%"}',
    'profile_id = corpus["context"]["result_id"]',
    'output["profile"] = corpus',
    'text_profile = query({"mode": "profile", "field": "lit"})',
    'assert text_profile["ok"] is True, text_profile',
    'assert text_profile["corpus"]["metrics"]["distinct_count"] == 2, text_profile',
    'assert text_profile["corpus"]["metrics"]["text_count"] == 3',
    'assert "units" not in text_profile["corpus"]["context"]',
    'unknown_mode = query({"mode": "nope"})',
    'assert unknown_mode == {"ok": False, "refused": "mode must be overview, elements or profile"}',
    'page = result_query({"result_id": elements_id, "section": "findings", "limit": 1, "offset": 1})',
    'assert page["ok"] is True, page',
    'assert page["corpus"]["metrics"]["matched"] == 2',
    'assert page["corpus"]["metrics"]["returned"] == 1',
    'assert page["corpus"]["findings"][0]["id"] == "f2"',
    'where = result_query({"result_id": elements_id, "where": [{"field": "name", "op": "contains", "value": "B"}], "limit": 10})',
    'assert where["corpus"]["metrics"]["matched"] == 1, where',
    'assert where["corpus"]["findings"][0]["id"] == "f2"',
    'sorted_page = result_query({"result_id": elements_id, "sort": "id", "descending": True, "limit": 1})',
    'assert sorted_page["corpus"]["findings"][0]["id"] == "f2", sorted_page',
    'grouped = result_query({"result_id": elements_id, "group_by": "kind", "limit": 10})',
    'assert grouped["corpus"]["metrics"]["groups"] == 1, grouped',
    'assert grouped["corpus"]["findings"][0] == {"group": "feature", "count": 2}',
    'profile_groups = result_query({"result_id": profile_id, "group_by": "statistic", "aggregate_field": "value", "limit": 10})',
    'assert profile_groups["corpus"]["metrics"]["groups"] == 6, profile_groups',
    'assert profile_groups["corpus"]["findings"][0]["group"] == "histogram"',
    'assert profile_groups["corpus"]["findings"][0]["count"] == 8',
    'metrics_page = result_query({"result_id": profile_id, "section": "metrics"})',
    'assert metrics_page["corpus"]["metrics"]["max"] == 4.0, metrics_page',
    'invalid_result = result_query({"result_id": "not-hex"})',
    'assert invalid_result == {"ok": False, "refused": "result_id must be a result artifact id from an earlier analysis"}',
    'distance = measure({"operation": "distance", "from_id": "f1", "to_id": "f2"})',
    'assert distance["ok"] is True, distance',
    'assert distance["corpus"]["metrics"]["distance"] == 5.0, distance',
    'assert distance["corpus"]["metrics"]["intersects"] is False',
    'assert distance["corpus"]["context"]["units"] == {"length": "m"}',
    'same = measure({"operation": "distance", "from_id": "f1", "to_id": "p1"})',
    'assert same["ok"] is True, same',
    'assert same["corpus"]["metrics"]["distance"] == 0.0',
    'assert same["corpus"]["metrics"]["intersects"] is True',
    'difference = measure({"operation": "surface-difference", "from_id": "s1", "to_id": "g1", "resolution": 8})',
    'assert difference["ok"] is True, difference',
    'metrics = difference["corpus"]["metrics"]',
    'assert metrics["cut_volume"] == 5.0, metrics',
    'assert metrics["fill_volume"] == 0.0, metrics',
    'assert metrics["net_volume"] == 5.0, metrics',
    'assert metrics["overlap_area"] == 1.0, metrics',
    'assert metrics["thickness_min"] == 5.0, metrics',
    'assert metrics["matched_samples"] == 64, metrics',
    'assert difference["corpus"]["context"]["quality"]["approximate"] is True',
    'assert difference["corpus"]["context"]["units"] == {"length": "m", "area": "m2", "volume": "m3"}',
    'output["distance"] = distance["corpus"]',
    'output["difference"] = difference["corpus"]',
    'output["result_ids"] = {"elements": elements_id, "profile": profile_id}',
    'assert "vertices" not in json.dumps(difference["corpus"])',
    'assert "origin" not in json.dumps(difference["corpus"])',
    'print(json.dumps(output, ensure_ascii=False))',
  ].join('\n')
  const result = spawnSync(python, ['-X', 'utf8', '-c', script], {
    encoding: 'utf8',
    env: { ...process.env, P0_WORKSPACE: workspace, PYTHONIOENCODING: 'utf-8' },
  })
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout)
  assert.equal(value.overview.source.id, 'iam_project_query')
  assert.equal(value.distance.source.id, 'iam_geometry_measure')
  assert.equal(value.difference.metrics.net_volume, 5)
  assert.equal(value.result_ids.elements.length, 16)
  assert.equal(value.result_ids.profile.length, 16)
  const resultFile = join(workspace, '.iax', 'results', `${value.result_ids.elements}.json`)
  assert.equal(existsSync(resultFile), true)
  const stored = JSON.parse(readFileSync(resultFile, 'utf8'))
  assert.equal(stored.schema, 'iax.local-result/1')
  assert.equal(stored.records.length, 2)
})


test('the host tools resolve the project path and keep only corpus or refusal values', async () => {
  const workspace = mkdtemp('p0-host-tools-')
  const fake = join(workspace, 'fake-bridge.py')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(fake, [
    'import json, sys',
    'verb = sys.argv[1]',
    'if "refuse" in " ".join(sys.argv):',
    '    print(json.dumps({"ok": False, "refused": "no object"}))',
    'else:',
    '    print(json.dumps({"ok": True, "corpus": {"schema": "iax.model-corpus/1",',
    '        "source": {"kind": "tool", "id": verb}, "summary": "ok"}}))',
  ].join('\n'))
  const bridgeHost = await loadToolHost('algorithm-bridge')
  const tools = fakeTools()
  const resolved = []
  const ctx = {
    tools,
    effect: (fn) => fn(),
    inject: (_deps, fn) => fn({}),
    get: name => name === 'modelDataPolicy'
      ? {
          level: 'standard',
          resolveFile: async (_id, path) => {
            resolved.push(path)
            return join(workspace, 'mine.iam')
          },
        }
      : undefined,
  }
  bridgeHost.index.apply(ctx, { bridge: fake, workspace, allowUnsafeExecution: true })
  assert.deepEqual([...tools.registered.keys()].filter(name => name.startsWith('iam_geometry_measure')
    || name.startsWith('iam_project_query') || name.startsWith('iam_result_query')).sort(),
  ['iam_geometry_measure', 'iam_project_query', 'iam_result_query'])
  const exec = { signal: new AbortController().signal, agent: { id: 'session-1' } }
  const query = await tools.registered.get('iam_project_query').execute({ project: 'mine.iam', mode: 'elements' }, exec)
  assert.equal(query.ok, true)
  assert.equal(query.corpus.schema, 'iax.model-corpus/1')
  assert.equal(query.corpus.summary, 'ok')
  assert.deepEqual(resolved, ['mine.iam'])
  const measure = await tools.registered.get('iam_geometry_measure').execute({
    project: 'mine.iam', operation: 'distance', from_id: 'refuse', to_id: 'b',
  }, exec)
  assert.deepEqual(measure, { ok: false, refused: 'no object' })
  const result = await tools.registered.get('iam_result_query').execute({ result_id: '0123456789abcdef' }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.corpus.summary, 'ok')
})
