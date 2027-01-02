import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

import { fakeTools, loadToolHost, mkdtemp, pluginRoot } from './helpers.mjs'

const python = process.env.IAX_PYTHON ?? process.env.PYTHON
  ?? (process.platform === 'win32' ? 'python' : 'python3')
const available = spawnSync(python, ['-V'], { encoding: 'utf8' }).status === 0
const skip = !available && `no Python interpreter (${python})`
const bridge = join(pluginRoot, 'algorithm-bridge', 'python', 'bridge.py')

test('registration, sensitivity, cache and acceptance templates stay corpus-first', { skip }, () => {
  const workspace = mkdtemp('p2-project-analysis-')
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
    '    RESOURCE_BLOCK_MODEL=8, RESOURCE_COMPOSITE=17,',
    '    LOCATION_ELEMENT=0, LOCATION_CELL=4, LOCATION_SUBBLOCK=7)',
    'SURFACE_VERTICES = [(0, 0, 10), (10, 0, 10), (10, 10, 10), (0, 10, 10)]',
    'SURFACE_TRIANGLES = [(0, 1, 2), (0, 2, 3)]',
    'SOURCE_POINTS = [(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0)]',
    'TARGET_POINTS = [(10.0, 20.0, 5.0), (10.0, 22.0, 5.0), (8.0, 20.0, 5.0), (10.0, 20.0, 7.0)]',
    'class Port:',
    '    coordinate_frame = "Test frame"',
    '    revision = 3',
    '    project_id = "project-p2"',
    '    def __enter__(self): return self',
    '    def __exit__(self, *args): return False',
    '    def coordinate_frame_info(self): return SimpleNamespace(epsg=0, located=1, metres_per_unit=1.0)',
    '    def coordinate_frame_string(self, kind): return "Test datum"',
    '    def ids(self, element_type):',
    '        return {',
    '            abi.ELEMENT_FEATURE: ["f1", "f2"],',
    '            abi.ELEMENT_SURFACE: ["s1"],',
    '            abi.ELEMENT_GRID_SURFACE: ["g1"],',
    '            abi.ELEMENT_POLYLINE_3D: ["p1", "p2"],',
    '            abi.ELEMENT_POINT_SET: ["ps1", "ps2"],',
    '            abi.ELEMENT_BLOCK_MODEL: ["bm1"],',
    '            abi.ELEMENT_FIELD: ["grade"],',
    '            abi.ELEMENT_ATTRIBUTE: ["bm-grade"],',
    '        }.get(element_type, [])',
    '    def element_strings(self, element_type, kind=None):',
    '        if element_type == abi.ELEMENT_FEATURE: return ["Road A", "Road B"]',
    '        return ["name"] * len(self.ids(element_type))',
    '    def element_name(self, element_id): return element_id',
    '    def element_geometry_ids(self, feature_id):',
    '        return {"f1": ["p1"], "f2": ["p2"]}.get(feature_id, [])',
    '    def read_points(self, element_type, element_id, project_coordinates=True):',
    '        if element_type == abi.ELEMENT_POLYLINE_3D:',
    '            return {"p1": [(0, 0, 0), (10, 0, 0)], "p2": [(0, 5, 0), (10, 5, 0)]}[element_id]',
    '        if element_type == abi.ELEMENT_POINT_SET:',
    '            return SOURCE_POINTS if element_id == "ps1" else TARGET_POINTS',
    '        if element_type == abi.ELEMENT_SURFACE: return SURFACE_VERTICES',
    '        return []',
    '    def resource(self, resource_type, resource_id):',
    '        if resource_type == abi.RESOURCE_GRID_SURFACE:',
    '            return {"origin": {"x": 0, "y": 0, "z": 0}, "spacing_x": 1.0, "spacing_y": 1.0,',
    '                    "width": 2, "height": 2, "elevations": [5, 5, 5, 5]}',
    '        if resource_type == abi.RESOURCE_POLYLINE_3D: return {"id": resource_id, "closed": False}',
    '        if resource_type == abi.RESOURCE_BLOCK_MODEL:',
    '            return {"origin": {"x": 0, "y": 0, "z": 0}, "block_size": {"x": 2, "y": 2, "z": 2},',
    '                    "count_x": 1, "count_y": 1, "count_z": 1,',
    '                    "u_axis": {"x": 1, "y": 0, "z": 0}, "v_axis": {"x": 0, "y": 1, "z": 0},',
    '                    "w_axis": {"x": 0, "y": 0, "z": 1}}',
    '        return {}',
    '    def line_set_segments(self, geometry_id): return []',
    '    def surface_vertices_page(self, geometry_id, offset, count, project_coordinates=True):',
    '        return SURFACE_VERTICES[offset:offset + count], len(SURFACE_VERTICES)',
    '    def surface_triangles_page(self, geometry_id, offset, count):',
    '        return SURFACE_TRIANGLES[offset:offset + count], len(SURFACE_TRIANGLES)',
    '    def field(self, field_id):',
    '        return {"id": "grade", "name": "Grade", "unit": "%", "value_type": "float32", "numeric": True}',
    '    def attribute_field_id(self, column_id): return "grade"',
    '    def attribute_element_id(self, column_id): return "bm-el"',
    '    def attribute_geometry_id(self, column_id): return "bm1"',
    '    def attribute_values(self, column_id): return [1.0, 2.0, 3.0, 4.0]',
    '    def attribute_info(self, column_id): return SimpleNamespace(value_count=4, location=4)',
    '    def block_model_cell_count(self, model_id): return 4',
    '    def block_leaf_volumes(self, model_id, offset, count):',
    '        return [10.0, 20.0, 30.0, 40.0][offset:offset + count]',
    '    def block_model_analysis(self, request, other=None):',
    '        return {"metrics": {"cells": 4, "matched_cells": 4, "groups": 1, "volume": 100.0}, "findings": []}',
    'fake_iam = types.ModuleType("iam")',
    'fake_iam._abi = abi',
    'fake_iam.IamError = IamError',
    'fake_iam.open = lambda project: Port()',
    'sys.modules["iam"] = fake_iam',
    'spec = importlib.util.spec_from_file_location("bridge_p2", ' + JSON.stringify(bridge) + ')',
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'workspace = Path(os.environ["P2_WORKSPACE"])',
    'def call(handler, **options): return handler(SimpleNamespace(**options))',
    'def query(request):',
    '    return call(module.verb_project_query, project="fake.iam", workspace=str(workspace), arguments=json.dumps(request))',
    'def measure(request):',
    '    return call(module.verb_geometry_measure, project="fake.iam", workspace=str(workspace), arguments=json.dumps(request))',
    'def acceptance(request):',
    '    return call(module.verb_acceptance_check, project="fake.iam", workspace=str(workspace), arguments=json.dumps(request))',
    'output = {}',
    'first = query({"mode": "overview"})',
    'assert first["ok"] is True and first["corpus"]["context"]["cache"]["hit"] is False, first',
    'second = query({"mode": "overview"})',
    'assert second["ok"] is True and second["corpus"]["context"]["cache"]["hit"] is True, second',
    'assert second["corpus"]["context"]["result_id"] == first["corpus"]["context"]["result_id"]',
    'assert list((workspace / ".iax" / "cache").glob("*.json"))',
    'output["cache"] = second["corpus"]',
    'registration = measure({"operation": "registration", "from_id": "ps1", "to_id": "ps2",',
    '                        "method": "ordered", "mode": "similarity"})',
    'assert registration["ok"] is True, registration',
    'reg = registration["corpus"]["metrics"]',
    'assert reg["correspondences"] == 4 and reg["inlier_ratio"] == 1.0, reg',
    'assert reg["scale"] == 2.0 and reg["rotation_angle_deg"] == 90.0, reg',
    'assert reg["rmse"] == 0.0 and reg["max_residual"] == 0.0, reg',
    'assert abs(reg["translation_distance"] - (10 * 10 + 20 * 20 + 5 * 5) ** 0.5) < 1e-4, reg',
    'sys.modules["iam_algorithms"] = None',
    'registration_py = measure({"operation": "registration", "from_id": "ps1", "to_id": "ps2",',
    '                           "method": "ordered", "mode": "similarity"})',
    'assert registration_py["ok"] is True, registration_py',
    'for key in ("correspondences", "scale", "rotation_angle_deg", "rmse", "max_residual"):',
    '    assert registration_py["corpus"]["metrics"][key] == reg[key], (key, registration_py["corpus"]["metrics"])',
    'output["registration"] = registration["corpus"]',
    'sensitivity = measure({"operation": "sensitivity", "base_operation": "surface-difference",',
    '                       "parameter": "resolution", "values": [8, 16],',
    '                       "from_id": "s1", "to_id": "g1"})',
    'assert sensitivity["ok"] is True, sensitivity',
    'sens = sensitivity["corpus"]["metrics"]',
    'assert sens["runs"] == 2 and sens["sensitive"] is False and sens["max_relative_spread"] == 0.0, sens',
    'assert len(sensitivity["corpus"]["findings"]) == 2',
    'output["sensitivity"] = sensitivity["corpus"]',
    'templates = acceptance({"template": "list"})',
    'assert templates["ok"] is True, templates',
    'names = {row["template"] for row in templates["corpus"]["findings"]}',
    'assert {"roadway-corridor", "equipment-clearance", "block-model-volume", "surface-difference", "drillhole-qa"} <= names, names',
    'equipment = acceptance({"template": "equipment-clearance", "parameters": {"from_id": "p1", "to_id": "p2"}})',
    'assert equipment["ok"] is True and equipment["corpus"]["metrics"]["passed_all"] is True, equipment',
    'roadway = acceptance({"template": "roadway-corridor", "parameters": {',
    '    "centerline_id": "p1", "against_id": "p2", "radius": 2, "min_clearance_m": 1, "max_gradient_deg": 5}})',
    'assert roadway["ok"] is True and roadway["corpus"]["metrics"]["passed_all"] is True, roadway',
    'block = acceptance({"template": "block-model-volume", "parameters": {',
    '    "block_model": "bm1", "fields": ["grade"], "min_volume": 50}})',
    'assert block["ok"] is True and block["corpus"]["metrics"]["passed_all"] is True, block',
    'block_fail = acceptance({"template": "block-model-volume", "parameters": {',
    '    "block_model": "bm1", "fields": ["grade"], "min_volume": 500}})',
    'assert block_fail["ok"] is True and block_fail["corpus"]["metrics"]["passed_all"] is False, block_fail',
    'rules_dir = workspace / ".iax" / "rules"',
    'rules_dir.mkdir(parents=True, exist_ok=True)',
    '(rules_dir / "engineering-rules.json").write_text(json.dumps({"equipment": {"required_clearance_m": 10}}), encoding="utf-8")',
    'equipment_default = acceptance({"template": "equipment-clearance", "parameters": {"from_id": "p1", "to_id": "p2"}})',
    'assert equipment_default["ok"] is True and equipment_default["corpus"]["metrics"]["passed_all"] is False, equipment_default',
    'templates_dir = workspace / ".iax" / "acceptance"',
    'templates_dir.mkdir(parents=True, exist_ok=True)',
    '(templates_dir / "templates.json").write_text(json.dumps({"distance-check": {',
    '    "title": "Distance at least one metre",',
    '    "analysis": {"tool": "geometry-measure", "arguments": {"operation": "distance"}},',
    '    "required": ["from_id", "to_id"], "defaults": {"min_distance": 1},',
    '    "rules": [{"id": "distance", "path": "metrics.distance", "op": "gte", "value_param": "min_distance"}]',
    '}}), encoding="utf-8")',
    'custom = acceptance({"template": "distance-check", "parameters": {"from_id": "p1", "to_id": "p2"}})',
    'assert custom["ok"] is True and custom["corpus"]["metrics"]["passed_all"] is True, custom',
    'missing = acceptance({"template": "block-model-volume", "parameters": {"block_model": "bm1"}})',
    'assert missing["ok"] is False and "min_volume" in missing["refused"], missing',
    'output["acceptance"] = equipment["corpus"]',
    'output["custom"] = custom["corpus"]',
    'print(json.dumps(output, ensure_ascii=False))',
  ].join('\n')
  const result = spawnSync(python, ['-X', 'utf8', '-c', script], {
    encoding: 'utf8',
    env: { ...process.env, P2_WORKSPACE: workspace, PYTHONIOENCODING: 'utf-8' },
  })
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout)
  assert.equal(value.cache.context.cache.hit, true)
  assert.equal(value.registration.metrics.scale, 2)
  assert.equal(value.sensitivity.metrics.sensitive, false)
  assert.equal(value.acceptance.metrics.passed_all, true)
  assert.equal(value.custom.metrics.passed_all, true)
})


test('the P2 host tool registers and forwards acceptance parameters', async () => {
  const workspace = mkdtemp('p2-host-tools-')
  const fake = join(workspace, 'fake-bridge.py')
  writeFileSync(fake, [
    'import json, sys',
    'verb = sys.argv[1]',
    'request = json.loads(sys.argv[sys.argv.index("--arguments") + 1])',
    'print(json.dumps({"ok": True, "corpus": {"schema": "iax.model-corpus/1",',
    '    "source": {"kind": "tool", "id": verb}, "summary": request.get("template", "ok")}}))',
  ].join('\n'))
  const bridgeHost = await loadToolHost('algorithm-bridge')
  const tools = fakeTools()
  const ctx = {
    tools,
    effect: fn => fn(),
    get: name => name === 'modelDataPolicy'
      ? { level: 'standard', resolveFile: async (_id, path) => join(workspace, path) }
      : undefined,
  }
  bridgeHost.index.apply(ctx, { bridge: fake, workspace, allowUnsafeExecution: true, legacyTools: true })
  const tool = tools.registered.get('iam_acceptance_check')
  assert.ok(tool)
  assert.ok(tool.parameters.properties.operation === undefined)
  const exec = { signal: new AbortController().signal, agent: { id: 'session-1' } }
  const result = await tool.execute({
    project: 'mine.iam', template: 'equipment-clearance', parameters: { from_id: 'a', to_id: 'b' },
  }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.corpus.summary, 'equipment-clearance')
  const measure = tools.registered.get('iam_geometry_measure')
  assert.ok(measure.parameters.properties.operation.enum.includes('registration'))
  assert.ok(measure.parameters.properties.operation.enum.includes('sensitivity'))
  assert.equal(existsSync(workspace), true)
})
