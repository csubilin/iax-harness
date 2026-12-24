import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { fakeTools, loadToolHost, mkdtemp, pluginRoot } from './helpers.mjs'

const python = process.env.IAX_PYTHON ?? process.env.PYTHON
  ?? (process.platform === 'win32' ? 'python' : 'python3')
const available = spawnSync(python, ['-V'], { encoding: 'utf8' }).status === 0
const skip = !available && `no Python interpreter (${python})`
const bridge = join(pluginRoot, 'algorithm-bridge', 'python', 'bridge.py')

test('block models, drillholes and P1 measurements stay corpus-first', { skip }, () => {
  const workspace = mkdtemp('p1-project-analysis-')
  const script = [
    'import importlib.util, json, os, sys, types',
    'from pathlib import Path',
    'from types import SimpleNamespace',
    'class IamError(Exception): pass',
    'abi = SimpleNamespace(',
    '    ELEMENT_FEATURE=1, ELEMENT_SURFACE=2, ELEMENT_GRID_SURFACE=3,',
    '    ELEMENT_POLYLINE_3D=4, ELEMENT_LINE_SET=5, ELEMENT_POINT_SET=6, ELEMENT_NETWORK=7,',
    '    ELEMENT_BLOCK_MODEL=8, ELEMENT_CROSS_SECTION=9, ELEMENT_COMPOSITE=10,',
    '    ELEMENT_FIELD=11, ELEMENT_ATTRIBUTE=12, ELEMENT_METADATA=2, FRAME_VERTICAL_DATUM=1,',
    '    RESOURCE_GRID_SURFACE=7, RESOURCE_POLYLINE_3D=6, RESOURCE_LINE_NETWORK=16,',
    '    RESOURCE_BLOCK_MODEL=8, RESOURCE_COMPOSITE=17)',
    'SURFACE_VERTICES = [(0, 0, 10), (10, 0, 10), (10, 10, 10), (0, 10, 10)]',
    'SURFACE_TRIANGLES = [(0, 1, 2), (0, 2, 3)]',
    'FIELDS = {',
    '    "grade": {"id": "grade", "name": "Grade", "unit": "%", "value_type": "float32", "numeric": True},',
    '    "rock": {"id": "rock", "name": "Rock", "unit": "", "value_type": "text", "numeric": False},',
    '    "level": {"id": "level", "name": "Level", "unit": "", "value_type": "integer", "numeric": True},',
    '    "interval.from": {"id": "interval.from", "name": "From", "unit": "m", "value_type": "number", "numeric": True},',
    '    "interval.to": {"id": "interval.to", "name": "To", "unit": "m", "value_type": "number", "numeric": True},',
    '    "interval.kind": {"id": "interval.kind", "name": "Kind", "unit": "1", "value_type": "integer", "numeric": True},',
    '    "sample.number": {"id": "sample.number", "name": "Sample", "unit": "", "value_type": "text", "numeric": False},',
    '    "component.TFe": {"id": "component.TFe", "name": "TFe", "unit": "%", "value_type": "number", "numeric": True},',
    '    "lithology.rock": {"id": "lithology.rock", "name": "Rock", "unit": "1", "value_type": "integer", "numeric": False},',
    '    "drill.kind": {"id": "drill.kind", "name": "Kind", "unit": "1", "value_type": "integer", "numeric": True},',
    '    "drill.depth": {"id": "drill.depth", "name": "Depth", "unit": "m", "value_type": "number", "numeric": True},',
    '}',
    'class Port:',
    '    def __init__(self, path="fake.iam"):',
    '        self.path = path',
    '        self.coordinate_frame = "Test frame"',
    '        self.revision = 4 if path != "fake-b.iam" else 5',
    '        self.project_id = "project-1"',
    '    def __enter__(self): return self',
    '    def __exit__(self, *args): return False',
    '    def coordinate_frame_info(self): return SimpleNamespace(epsg=0, located=1, metres_per_unit=1.0)',
    '    def coordinate_frame_string(self, kind): return "Test datum"',
    '    def ids(self, element_type):',
    '        return {',
    '            abi.ELEMENT_FEATURE: ["f1", "f2", "drill.H1", "drill.H2"],',
    '            abi.ELEMENT_SURFACE: ["s1"],',
    '            abi.ELEMENT_POLYLINE_3D: ["p1", "p2", "h1.trace", "h2.trace"],',
    '            abi.ELEMENT_LINE_SET: ["h1.samples", "h1.litho", "h2.samples"],',
    '            abi.ELEMENT_BLOCK_MODEL: ["bm1"],',
    '            abi.ELEMENT_FIELD: list(FIELDS),',
    '            abi.ELEMENT_ATTRIBUTE: [row[0] for row in self.columns()],',
    '        }.get(element_type, [])',
    '    def element_strings(self, element_type, kind=None):',
    '        if element_type == abi.ELEMENT_FEATURE:',
    '            return ["Road A", "Road B", "H1", "H2"]',
    '        if element_type == abi.ELEMENT_SURFACE: return ["Surface 1"]',
    '        if element_type == abi.ELEMENT_POLYLINE_3D: return ["Poly 1", "Poly 2", "H1 trace", "H2 trace"]',
    '        if element_type == abi.ELEMENT_LINE_SET: return ["H1 samples", "H1 litho", "H2 samples"]',
    '        if element_type == abi.ELEMENT_BLOCK_MODEL: return ["Orebody"]',
    '        return [""] * len(self.ids(element_type))',
    '    def element_name(self, element_id):',
    '        return {"f1": "Road A", "f2": "Road B", "drill.H1": "H1", "drill.H2": "H2"}.get(element_id, element_id)',
    '    def element_geometry_ids(self, feature_id):',
    '        return {',
    '            "f1": ["p1"], "f2": ["p2"],',
    '            "drill.H1": ["h1.trace", "h1.samples", "h1.litho"],',
    '            "drill.H2": ["h2.trace", "h2.samples"],',
    '        }.get(feature_id, [])',
    '    def read_points(self, element_type, element_id, project_coordinates=True):',
    '        if element_type == abi.ELEMENT_POLYLINE_3D:',
    '            return {',
    '                "p1": [(0, 0, 0), (10, 0, 0)], "p2": [(0, 5, 0), (10, 5, 0)],',
    '                "h1.trace": [(0, 0, 0), (0, 0, 30)], "h2.trace": [(20, 0, 0), (20, 0, 10)],',
    '            }[element_id]',
    '        if element_type == abi.ELEMENT_SURFACE: return SURFACE_VERTICES',
    '        return []',
    '    def resource(self, resource_type, resource_id):',
    '        if resource_type == abi.RESOURCE_BLOCK_MODEL:',
    '            return {"origin": {"x": 0, "y": 0, "z": 0}, "block_size": {"x": 2, "y": 2, "z": 2},',
    '                    "count_x": 1, "count_y": 1, "count_z": 1,',
    '                    "u_axis": {"x": 1, "y": 0, "z": 0}, "v_axis": {"x": 0, "y": 1, "z": 0},',
    '                    "w_axis": {"x": 0, "y": 0, "z": 1}}',
    '        if resource_type == abi.RESOURCE_POLYLINE_3D:',
    '            return {"id": resource_id, "closed": False}',
    '        if resource_type == abi.RESOURCE_FIELD:',
    '            return FIELDS.get(resource_id, {})',
    '        return {}',
    '    def line_set_segments(self, geometry_id): return []',
    '    def surface_vertices_page(self, geometry_id, offset, count, project_coordinates=True):',
    '        return SURFACE_VERTICES[offset:offset + count], len(SURFACE_VERTICES)',
    '    def surface_triangles_page(self, geometry_id, offset, count):',
    '        return SURFACE_TRIANGLES[offset:offset + count], len(SURFACE_TRIANGLES)',
    '    def field(self, field_id): return dict(FIELDS[field_id])',
    '    def columns(self):',
    '        grade = [1.0, 2.0, 3.0, 4.0] if self.path != "fake-b.iam" else [1.0, 2.0, 3.5, 5.0]',
    '        return [',
    '            ("h1.samples/from", "interval.from", "drill.H1", "h1.samples", [0.0, 2.0, 4.0, 8.0, 12.0]),',
    '            ("h1.samples/to", "interval.to", "drill.H1", "h1.samples", [2.0, 4.0, 6.0, 10.0, 11.0]),',
    '            ("h1.samples/kind", "interval.kind", "drill.H1", "h1.samples", [1, 1, 1, 1, 1]),',
    '            ("h1.samples/number", "sample.number", "drill.H1", "h1.samples", ["1", "1", "2", "3", "4"]),',
    '            ("h1.samples/tfe", "component.TFe", "drill.H1", "h1.samples", [10.0, 20.0, None, 30.0, 40.0]),',
    '            ("h1.litho/from", "interval.from", "drill.H1", "h1.litho", [0.0, 5.0]),',
    '            ("h1.litho/to", "interval.to", "drill.H1", "h1.litho", [5.0, 10.0]),',
    '            ("h1.litho/kind", "interval.kind", "drill.H1", "h1.litho", [2, 2]),',
    '            ("h1.litho/rock", "lithology.rock", "drill.H1", "h1.litho", ["ore", "waste"]),',
    '            ("h1.kind", "drill.kind", "drill.H1", "", [1]),',
    '            ("h1.trace/depth", "drill.depth", "drill.H1", "h1.trace", [0.0, 30.0]),',
    '            ("h2.samples/from", "interval.from", "drill.H2", "h2.samples", [0.0, 4.0, 8.0]),',
    '            ("h2.samples/to", "interval.to", "drill.H2", "h2.samples", [6.0, 8.0, 12.0]),',
    '            ("h2.samples/kind", "interval.kind", "drill.H2", "h2.samples", [1, 1, 1]),',
    '            ("h2.samples/tfe", "component.TFe", "drill.H2", "h2.samples", [5.0, 5.0, 5.0]),',
    '            ("bm-grade", "grade", "bm-el", "bm1", grade),',
    '            ("bm-rock", "rock", "bm-el", "bm1", ["ore", "waste", "ore", "ore"]),',
    '            ("bm-level", "level", "bm-el", "bm1", [100, 200, 200, 100]),',
    '        ]',
    '    def _column_values(self):',
    '        return {row[0]: list(row[4]) for row in self.columns()}',
    '    def attribute_field_id(self, column_id):',
    '        return next(row[1] for row in self.columns() if row[0] == column_id)',
    '    def attribute_element_id(self, column_id):',
    '        return next(row[2] for row in self.columns() if row[0] == column_id)',
    '    def attribute_geometry_id(self, column_id):',
    '        return next(row[3] for row in self.columns() if row[0] == column_id)',
    '    def attribute_values(self, column_id):',
    '        return list(self._column_values()[column_id])',
    '    def attribute_info(self, column_id):',
    '        return SimpleNamespace(value_count=len(self._column_values()[column_id]), location=0)',
    '    def block_model_cell_count(self, model_id): return 4',
    '    def block_leaf_volumes(self, model_id, offset, count):',
    '        return [10.0, 20.0, 30.0, 40.0][offset:offset + count]',
    '    def block_cell_center(self, model_id, index, project_coordinates=True):',
    '        return [(1.0, 1.0, 1.0), (1.0, 1.0, 2.0), (2.0, 2.0, 3.0), (3.0, 3.0, 4.0)][index]',
    '    def drill_hole_trace_deviation(self, trace_id): return 0.0',
    '    def drill_hole_intervals_deviation(self, line_set_id): return 0.0',
    'fake_iam = types.ModuleType("iam")',
    'fake_iam._abi = abi',
    'fake_iam.IamError = IamError',
    'fake_iam.open = lambda project: Port(project)',
    'sys.modules["iam"] = fake_iam',
    'spec = importlib.util.spec_from_file_location("bridge_p1", ' + JSON.stringify(bridge) + ')',
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'workspace = os.environ["P1_WORKSPACE"]',
    'def call(handler, **options): return handler(SimpleNamespace(**options))',
    'def block(request, project="fake-a.iam"):',
    '    return call(module.verb_block_model_query, project=project, workspace=workspace, arguments=json.dumps(request))',
    'def drill(request):',
    '    return call(module.verb_drillhole_query, project="fake.iam", workspace=workspace, arguments=json.dumps(request))',
    'def measure(request):',
    '    return call(module.verb_geometry_measure, project="fake.iam", workspace=workspace, arguments=json.dumps(request))',
    'output = {}',
    'aggregate = block({"operation": "aggregate", "block_model": "bm1", "fields": ["grade"], "group_by": "level", "density": 2.5})',
    'assert aggregate["ok"] is True, aggregate',
    'metrics = aggregate["corpus"]["metrics"]',
    'assert metrics["cells"] == 4 and metrics["matched_cells"] == 4 and metrics["groups"] == 2, metrics',
    'assert metrics["volume"] == 100.0 and metrics["tonnage"] == 250.0, metrics',
    'assert any(row.get("group") == 200 and row.get("mean") == 2.5 and row.get("cells") == 2 for row in aggregate["corpus"]["findings"])',
    'filtered = block({"operation": "aggregate", "block_model": "bm1", "fields": ["grade"],',
    '                  "filters": [{"field": "rock", "op": "eq", "value": "ore"}], "top_k": 1, "histogram_bins": 2})',
    'assert filtered["ok"] is True, filtered',
    'assert filtered["corpus"]["metrics"]["matched_cells"] == 3, filtered',
    'assert any(row.get("kind") == "top_cell" and row.get("value") == 4.0 for row in filtered["corpus"]["findings"])',
    'assert any(row.get("kind") == "histogram" for row in filtered["corpus"]["findings"])',
    'spatial = block({"operation": "aggregate", "block_model": "bm1", "fields": ["grade"],',
    '                 "bbox": [0, 0, 0, 1.5, 1.5, 1.5]})',
    'assert spatial["ok"] is True and spatial["corpus"]["metrics"]["matched_cells"] == 1, spatial',
    'diff = block({"operation": "diff", "block_model": "bm1", "fields": ["grade"], "other_project": "fake-b.iam"})',
    'assert diff["ok"] is True, diff',
    'assert diff["corpus"]["metrics"]["changed_cells"] == 2, diff',
    'assert diff["corpus"]["findings"][0]["changed"] == 2, diff',
    'assert diff["corpus"]["findings"][0]["weighted_mean_delta"] == 0.55, diff',
    'summary = drill({"mode": "summary"})',
    'assert summary["ok"] is True, summary',
    'assert summary["corpus"]["metrics"]["holes"] == 2, summary',
    'assert summary["corpus"]["metrics"]["sample_intervals"] == 8, summary',
    'assert summary["corpus"]["metrics"]["lithology_intervals"] == 2, summary',
    'qa = drill({"mode": "qa"})',
    'assert qa["ok"] is True, qa',
    'counts = qa["corpus"]["metrics"]["issue_counts"]',
    'assert counts["interval_overlap"] == 1, counts',
    'assert counts["interval_gap"] == 1, counts',
    'assert counts["invalid_interval"] == 1, counts',
    'assert counts["beyond_trace"] == 1, counts',
    'assert counts["duplicate_sample_number"] == 1, counts',
    'assert counts["missing_component_value"] == 1, counts',
    'intervals = drill({"mode": "intervals", "component": "TFe", "min_value": 15, "from_depth": 0, "to_depth": 6})',
    'assert intervals["ok"] is True, intervals',
    'assert intervals["corpus"]["metrics"]["matched_intervals"] == 1, intervals',
    'assert intervals["corpus"]["findings"][0]["value"] == 20.0, intervals',
    'rock = drill({"mode": "intervals", "kind": "sample", "component": "TFe", "lithology": "ore"})',
    'assert rock["ok"] is True, rock',
    'assert rock["corpus"]["metrics"]["matched_intervals"] == 3, rock',
    'composite = drill({"mode": "composite", "hole": "drill.H1", "component": "TFe", "length": 4, "cutoff": 25})',
    'assert composite["ok"] is True, composite',
    'assert composite["corpus"]["metrics"]["composites"] == 2, composite',
    'assert composite["corpus"]["metrics"]["above_cutoff"] == 1, composite',
    'assert composite["corpus"]["findings"][0]["value"] == 30.0, composite',
    'clearance = measure({"operation": "clearance", "from_id": "p1", "kind": "feature", "max_distance": 10})',
    'assert clearance["ok"] is True, clearance',
    'assert clearance["corpus"]["metrics"]["returned"] == 4, clearance',
    'assert clearance["corpus"]["metrics"]["intersections"] == 2, clearance',
    'section = measure({"operation": "section-summary", "object_id": "s1", "origin": [5, 0, 0], "normal": [1, 0, 0]})',
    'assert section["ok"] is True, section',
    'assert section["corpus"]["metrics"]["length"] == 10.0, section',
    'assert section["corpus"]["metrics"]["segments"] == 2, section',
    'corridor = measure({"operation": "corridor-summary", "centerline_id": "p1", "radius": 2, "step": 5, "against_id": "p2"})',
    'assert corridor["ok"] is True, corridor',
    'assert corridor["corpus"]["metrics"]["centerline_length"] == 10.0, corridor',
    'assert corridor["corpus"]["metrics"]["min_clearance"] == 5.0, corridor',
    'assert corridor["corpus"]["metrics"]["conflict_samples"] == 0, corridor',
    'output["aggregate"] = aggregate["corpus"]',
    'output["diff"] = diff["corpus"]',
    'output["qa"] = qa["corpus"]',
    'output["composite"] = composite["corpus"]',
    'output["section"] = section["corpus"]',
    'output["corridor"] = corridor["corpus"]',
    'print(json.dumps(output, ensure_ascii=False))',
  ].join('\n')
  const result = spawnSync(python, ['-X', 'utf8', '-c', script], {
    encoding: 'utf8',
    env: { ...process.env, P1_WORKSPACE: workspace, PYTHONIOENCODING: 'utf-8' },
  })
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout)
  assert.equal(value.aggregate.source.id, 'iam_block_model_query')
  assert.equal(value.diff.metrics.changed_cells, 2)
  assert.equal(value.qa.source.id, 'iam_drillhole_query')
  assert.equal(value.composite.metrics.above_cutoff, 1)
  assert.equal(value.section.metrics.length, 10)
  assert.equal(value.corridor.metrics.min_clearance, 5)
})


const platformRoot = process.env.IAX_PLATFORM_ROOT ?? resolve(pluginRoot, '..', '..', '..', '..', 'IAX')
const drawingQuery = [
  process.platform === 'win32' ? 'build/exe/win-native/IaxDrawingQuery.exe' : 'build/exe/linux-native/IaxDrawingQuery',
  process.platform === 'darwin' ? 'build/exe/macos-native/IaxDrawingQuery' : '',
].map(path => path && resolve(platformRoot, path)).find(path => path && existsSync(path))
const drawingFixture = process.env.IAX_DRAWING_FIXTURE
  ?? 'd:/dev/Flatform/workspace/5/矿体三维模型_0m水平剖面图.iaxp'

test('drawing stats and diff stay corpus-first', {
  skip: !drawingQuery || !existsSync(drawingFixture) ? 'needs the native drawing query and fixture' : false,
}, async () => {
  const modulePath = join(pluginRoot, 'import', 'lib', 'import-and-describe-tools.js')
  const importTools = await import(pathToFileURL(modulePath).href)
  const tool = importTools.createDrawingStatsTool({})
  const exec = { signal: new AbortController().signal, agent: { id: 'session-1' } }
  const stats = await tool.execute({ operation: 'stats', path: drawingFixture }, exec)
  assert.equal(stats.ok, true)
  assert.equal(stats.corpus.source.id, 'iam_drawing_stats')
  assert.ok(stats.corpus.metrics.entities > 0)
  assert.ok(stats.corpus.metrics.length_total > 0)
  assert.ok(stats.corpus.findings.some(row => row.dimension === 'class' && row.count > 0))
  const diff = await tool.execute({ operation: 'diff', from_path: drawingFixture, to_path: drawingFixture }, exec)
  assert.equal(diff.ok, true)
  assert.equal(diff.corpus.metrics.changed, 0)
  assert.equal(diff.corpus.metrics.added, 0)
  assert.equal(diff.corpus.metrics.removed, 0)
  assert.equal(diff.corpus.metrics.unchanged, stats.corpus.metrics.entities)
})


test('the P1 host tools register and resolve both project paths for diff', async () => {
  const workspace = mkdtemp('p1-host-tools-')
  const fake = join(workspace, 'fake-bridge.py')
  writeFileSync(fake, [
    'import json, sys',
    'verb = sys.argv[1]',
    'print(json.dumps({"ok": True, "corpus": {"schema": "iax.model-corpus/1",',
    '    "source": {"kind": "tool", "id": verb}, "summary": "ok"}}))',
  ].join('\n'))
  const bridgeHost = await loadToolHost('algorithm-bridge')
  const tools = fakeTools()
  const resolved = []
  const ctx = {
    tools,
    effect: fn => fn(),
    inject: (_deps, fn) => fn({}),
    get: name => name === 'modelDataPolicy'
      ? {
          level: 'standard',
          resolveFile: async (_id, path) => {
            resolved.push(path)
            return join(workspace, path)
          },
        }
      : undefined,
  }
  bridgeHost.index.apply(ctx, { bridge: fake, workspace, allowUnsafeExecution: true })
  assert.ok(tools.registered.get('iam_block_model_query'))
  assert.ok(tools.registered.get('iam_drillhole_query'))
  const exec = { signal: new AbortController().signal, agent: { id: 'session-1' } }
  const diff = await tools.registered.get('iam_block_model_query').execute({
    project: 'a.iam', operation: 'diff', block_model: 'bm', other_project: 'b.iam',
  }, exec)
  assert.equal(diff.ok, true)
  assert.deepEqual(resolved, ['a.iam', 'b.iam'])
  const drill = await tools.registered.get('iam_drillhole_query').execute({ project: 'a.iam', mode: 'qa' }, exec)
  assert.equal(drill.ok, true)
  assert.equal(drill.corpus.source.id, 'drillhole-query')
})
