import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include, { applyEntryPatches, parseEntryYaml, stringifyEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'

const projectTools = [
  'iac_create_project', 'iac_save_project', 'iac_read_project_alignment', 'iac_edit_project_alignment',
  'iac_read_project_corridor', 'iac_inspect_corridor', 'iac_set_out_corridor', 'iac_corridor_daylight',
  'iac_edit_project_design', 'iac_generate_corridor_tin', 'iac_grid_to_tin', 'iac_survey_to_tin',
  'iac_rebuild_survey_tin', 'iac_merge_corridor_tins',
  'iac_inspect_project', 'iac_inspect_frame', 'iac_inspect_road', 'iac_inspect_store', 'iac_read_tin_page',
  'iac_list_project_resources', 'iac_earthwork', 'iac_tin_earthwork', 'iac_mass_haul', 'iac_site_topology',
  'iac_storm_analysis', 'iac_pressure_analysis', 'iac_control_adjustment',
  'iac_pipe_measure', 'iac_pipe_hydraulics', 'iac_pipe_clearance', 'iac_pipe_headloss',
  'iac_plot_plan', 'iac_plot_profile', 'iac_plot_section', 'iac_inspect_plot', 'iac_export_drawing', 'iac_export_ifc',
]

test('the adapter rejects duplicate keys, excessive input and invalid JSON without a partial result', () => {
  const executable = process.env.IAC_ALIGNMENT_TOOL
  assert.ok(executable, 'Set IAC_ALIGNMENT_TOOL to the built native adapter.')
  for (const [input, message] of [
    ['{"schema_version":1,"schema_version":1}', /unique field names/u],
    ['['.repeat(32) + ']'.repeat(32), /nesting/u],
    [' '.repeat(1024 * 1024 + 1), /exceeds 1 MiB/u],
    ['{}\0{}', /raw NUL byte/u],
  ]) {
    const result = spawnSync(executable, [], { input, encoding: 'utf8', timeout: 15000 })
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, message)
  }
})

test('a Loader composition exposes Civil queries and unregisters them on disposal', async () => {
  const executable = process.env.IAC_ALIGNMENT_TOOL
  assert.ok(executable, 'Set IAC_ALIGNMENT_TOOL to the built native adapter.')
  const directory = await mkdtemp(join(tmpdir(), 'iac-alignment-'))
  const ctx = new Context()
  try {
    const patch = parseEntryYaml(await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8'))
    const configPath = join(directory, 'cordis.yml')
    const rows = [
      ['session-data-persisted', '@deepseek-ai/dsh-session-data-persisted'],
      ['session-projections', '@deepseek-ai/dsh-session-projection'],
      ['system-prompt', '@deepseek-ai/dsh-system-prompt'],
      ['tools', '@deepseek-ai/dsh-tools'],
      ['native-tool-registry', '@deepseek-ai/dsh-tool-registry-native'],
    ].map(([id, name]) => ({ id, name }))
    const entries = applyEntryPatches(rows, patch).data
      .map(entry => ({ ...entry, name: import.meta.resolve(entry.name) }))
    await writeFile(configPath, stringifyEntryYaml(entries))
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await ctx.loader.await()

    const tool = ctx.tools.get('iac_alignment_evaluate')
    assert.ok(tool)
    const locate = ctx.tools.get('iac_alignment_locate_station')
    assert.ok(locate)
    const project = ctx.tools.get('iac_alignment_project_point')
    assert.ok(project)
    const survey = ctx.tools.get('iac_check_survey_point')
    const surveyBatch = ctx.tools.get('iac_check_survey_points')
    const terrain = ctx.tools.get('iac_terrain_sample')
    const section = ctx.tools.get('iac_cut_tin_section')
    for (const name of projectTools) assert.equal(Boolean(ctx.tools.get(name)), Boolean(process.env.IAC_PROJECT_TOOL), name)
    const args = {
      alignment: {
        start_x_m: 0, start_y_m: 0, start_heading_rad: 0, start_station_m: 100,
        segments: [{ length_m: 10, curvature_per_m: 0 }],
        station_equations: [{ distance_m: 5, ahead_station_m: 200, increasing: false }],
        profile: { start_distance_m: 0, start_elevation_m: 20, start_grade: 0.1, segments: [{ length_m: 10, end_grade: 0.3 }] },
      },
      queries: [{ distance_m: 5, left_offset_m: 2 }, { distance_m: 10 }],
    }
    async function invoke(name, input) {
      const { results } = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: 'alignment', name, arguments: JSON.stringify(input) }],
        signal: new AbortController().signal,
      })
      return results[0].result
    }
    function resultValue(result) {
      assert.equal(result.isError, false, result.content[0].text)
      return JSON.parse(result.content[0].text)
    }
    function assertInvalid(result, message) {
      assert.equal(result.isError, true)
      assert.equal(result.error.info.name, 'ToolArgsError')
      assert.equal(result.error.info.code, 'INVALID_ARGS')
      assert.match(result.content[0].text, message)
    }

    assert.deepEqual(resultValue(await invoke(tool.name, args)), {
      schema_version: 1, length_m: 10,
      samples: [
        { distance_m: 5, left_offset_m: 2, x_m: 5, y_m: 2, heading_rad: 0, station_m: 200,
          back_station_m: 105, segment_index: 0, profile: { elevation_m: 20.75, grade: 0.2 } },
        { distance_m: 10, left_offset_m: 0, x_m: 10, y_m: 0, heading_rad: 0, station_m: 195,
          segment_index: 0, profile: { elevation_m: 22, grade: 0.3 } },
      ],
    })
    const transitionSample = resultValue(await invoke(tool.name, {
      alignment: { ...args.alignment, segments: [{ length_m: 100, curvature_per_m: 0, end_curvature_per_m: 0.02 }] },
      queries: [{ distance_m: 50 }],
    })).samples[0]
    assert.ok(Math.abs(transitionSample.x_m - 49.68840292147947) < 1e-10)
    assert.ok(Math.abs(transitionSample.y_m - 4.148102426854748) < 1e-10)
    assert.equal(transitionSample.heading_rad, 0.25)
    assertInvalid(await invoke(tool.name, {
      alignment: { ...args.alignment, segments: [{ length_m: 100, curvature_per_m: 0.2, end_curvature_per_m: -0.2 }] },
      queries: [{ distance_m: 50 }],
    }), /absolute turn/u)
    for (const [queries, message] of [[[{ distance_m: 11 }], /Query distance/u], [[{ distance_m: 5, offset_m: 2 }], /offset_m/u]]) {
      assertInvalid(await invoke(tool.name, { ...args, queries }), message)
    }

    const overlap = { ...args.alignment, station_equations: [{ distance_m: 5, ahead_station_m: 103, increasing: false }] }
    const stationQuery = { alignment: overlap, station_m: 103, limit: 1 }
    const first = resultValue(await invoke(locate.name, stationQuery))
    assert.deepEqual(first, { schema_version: 1, length_m: 10, station_m: 103, total_matches: 2,
      matches: [{ distance_m: 3, kind: 'regular' }], next_after_distance_m: 3 })
    const second = resultValue(await invoke(locate.name, { ...stationQuery, after_distance_m: first.next_after_distance_m }))
    assert.deepEqual(second, { schema_version: 1, length_m: 10, station_m: 103, total_matches: 2,
      matches: [{ distance_m: 5, kind: 'ahead' }] })
    assert.equal(resultValue(await invoke(tool.name, { alignment: overlap, queries: [{ distance_m: second.matches[0].distance_m }] }))
      .samples[0].station_m, 103)
    assert.deepEqual(resultValue(await invoke(locate.name, { alignment: args.alignment, station_m: 150 })), {
      schema_version: 1, length_m: 10, station_m: 150, total_matches: 0, matches: [],
    })
    assertInvalid(await invoke(locate.name, { ...stationQuery, limit: 0 }), /limit/u)
    assertInvalid(await invoke(locate.name, { ...stationQuery, after_distance_m: 11 }), /after_distance_m/u)

    const repeated = { ...overlap, profile: undefined, start_station_m: 0, segments: [{ length_m: 131, curvature_per_m: 0 }],
      station_equations: Array.from({ length: 65 }, (_, index) => ({ distance_m: 2 * index + 2, ahead_station_m: 0, increasing: true })) }
    const firstPage = resultValue(await invoke(locate.name, { alignment: repeated, station_m: 1 }))
    assert.equal(firstPage.total_matches, 66)
    assert.equal(firstPage.matches.length, 64)
    assert.equal(firstPage.next_after_distance_m, 127)
    const lastPage = resultValue(await invoke(locate.name, { alignment: repeated, station_m: 1, after_distance_m: firstPage.next_after_distance_m }))
    assert.deepEqual(lastPage.matches, [{ distance_m: 129, kind: 'regular' }, { distance_m: 131, kind: 'regular' }])
    assert.equal(lastPage.next_after_distance_m, undefined)

    const projected = resultValue(await invoke(project.name, {
      alignment: args.alignment, x_m: 5, y_m: 2, max_plan_distance_m: 3,
    }))
    assert.deepEqual(projected.candidates, [{
      distance_m: 5, station_m: 200, back_station_m: 105, left_offset_m: 2, plan_distance_m: 2,
      tangent_offset_m: 0, kind: 'normal', centreline_x_m: 5, centreline_y_m: 0, heading_rad: 0,
      segment_index: 0, profile: { elevation_m: 20.75, grade: 0.2 },
    }])
    assert.equal(projected.total_ambiguous_intervals, 0)
    assertInvalid(await invoke(project.name, {
      alignment: args.alignment, x_m: 5, y_m: 2, max_plan_distance_m: -1,
    }), /nonnegative/u)

    if (process.env.IAC_PROJECT_TOOL) {
      assert.ok(survey)
      assert.ok(surveyBatch)
      assert.ok(terrain)
      assert.ok(section)
      const fixture = process.env.IAC_SURVEY_FIXTURE
      assert.ok(fixture, 'Set IAC_SURVEY_FIXTURE to the built Civil SurveyCheck fixture.')
      const query = { project_path: fixture, survey_point_id: 'survey-check', max_plan_distance_m: 2,
        design_tin_id: 'ramp-priority', limit: 1 }
      const main = resultValue(await invoke(survey.name, query))
      assert.equal(main.total_candidates, 2)
      assert.equal(main.next_candidate_offset, 1)
      assert.equal(main.candidates[0].route_id, 'main-route')
      assert.equal(main.candidates[0].profiles[0].measured_minus_design_m, 2.75)
      assert.ok(Math.abs(main.surface.measured_minus_design_m - 0.3680232558139531) < 1e-10)
      const ramp = resultValue(await invoke(survey.name, { ...query, candidate_offset: main.next_candidate_offset }))
      assert.equal(ramp.candidates[0].route_id, 'ramp-route')
      assert.equal(ramp.candidates[0].left_offset_m, -1)
      assert.equal(ramp.next_candidate_offset, undefined)
      assertInvalid(await invoke(survey.name, { ...query, project_path: 'relative.iac' }), /absolute/u)
      const batch = resultValue(await invoke(surveyBatch.name, {
        project_path: fixture, design_tin_id: 'ramp-priority', max_plan_distance_m: 1,
        elevation_basis: 'surface', max_plan_error_m: 0.5, max_elevation_error_m: 0.2,
        observations: [{ survey_point_id: 'survey-check' }, { x_m: 5, y_m: 2, z_m: 8.1 },
          { x_m: 5, y_m: 2, z_m: 9 }, { x_m: 20, y_m: 0, z_m: 6 }, { x_m: 10.5, y_m: 0, z_m: 6 }],
      }))
      assert.deepEqual(batch.summary, { accepted: 1, ambiguous: 1, no_design_coverage: 1, no_route: 1, outside_tolerance: 1 })
      assert.deepEqual(batch.results.map(row => row.status),
        ['ambiguous', 'accepted', 'outside_tolerance', 'no_route', 'no_design_coverage'])
      assert.match(batch.revision, /^\d+$/u)
      if (fixture.endsWith('.iach')) assert.equal(batch.terrain_read.indexed, true)
      const sampled = resultValue(await invoke(terrain.name, { project_path: fixture, tin_id: 'ramp-priority', x_m: 5, y_m: 2 }))
      assert.equal(sampled.covered, true)
      assert.equal(sampled.elevation_m, 8)
      const sectionQuery = { project_path: fixture, tin_id: 'ramp-priority', route_id: 'ramp-route',
        distance_m: 5, left_width_m: 1, right_width_m: 1, limit: 1 }
      const sectionFirst = resultValue(await invoke(section.name, sectionQuery))
      assert.equal(sectionFirst.spans.length, 1)
      assert.equal(sectionFirst.spans[0].start.offset_m, -1)
      assert.equal(sectionFirst.next_offset, 1)
      const sectionNext = resultValue(await invoke(section.name, { ...sectionQuery, offset: sectionFirst.next_offset }))
      assert.equal(sectionFirst.spans[0].end.offset_m, sectionNext.spans[0].start.offset_m)

      // The portable companion is generated by CivilProjectTests. A .iach run
      // also needs it as a columnar store, which the newly exposed save tool can
      // produce here instead of depending on a fixture the native tests do not
      // write.
      const companion = join(dirname(fixture), 'roundtrip.iac')
      const project_path = fixture.endsWith('.iach')
        ? join(directory, 'ExampleProject.iach')
        : companion
      if (fixture.endsWith('.iach')) {
        const converted = resultValue(await invoke('iac_save_project', {
          project_path: companion, output_path: project_path, output_format: 'iach',
        }))
        assert.equal(converted.format, 'iach')
      }
      const inspected = resultValue(await invoke('iac_inspect_project', { project_path }))
      assert.equal(inspected.project_id, 'example-road')
      assert.equal(inspected.revision, '3')
      assert.equal(inspected.sample_line_groups, 1)
      assert.equal(inspected.sites, 1)
      const site = resultValue(await invoke('iac_site_topology', { project_path, site_id: 'site-north' }))
      assert.equal(site.parcels.length, 3)
      assert.ok(Math.abs(site.gap_m2 - 132) < 1e-10)
      assert.deepEqual(site.adjacencies.map(row => row.shared_length_m), [4, 5])
      const sites = resultValue(await invoke('iac_list_project_resources', { project_path, resource: 'sites' }))
      assert.deepEqual(sites.items, [{ id: 'site-north' }])
      const storm = resultValue(await invoke('iac_storm_analysis', {
        project_path, rainfall_intensity_mm_per_h: 50, network_id: 'storm',
      }))
      assert.equal(storm.catchments.length, 2)
      assert.equal(storm.pipes.length, 2)
      assert.ok(Math.abs(storm.nodes[0].inflow_m3_s - 0.2638888888888889) < 1e-12)
      assert.ok(Math.abs(storm.pipes[0].design_flow_m3_s - 0.2638888888888889) < 1e-12)
      assert.equal(storm.pipes[0].surcharged, false)
      const pressure = resultValue(await invoke('iac_pressure_analysis', {
        project_path, network_id: 'water',
      }))
      assert.equal(pressure.nodes.length, 3)
      assert.equal(pressure.pumps.length, 1)
      assert.ok(Math.abs(pressure.nodes[1].pressure_m - 26) < 1e-8)
      assert.ok(Math.abs(pressure.pumps[0].head_gain_m - 18) < 1e-8)
      assert.equal(pressure.nodes[0].fixed_head, true)
      const control = resultValue(await invoke('iac_control_adjustment', {
        project_path, network_id: 'control',
      }))
      assert.equal(control.points.length, 3)
      assert.ok(Math.abs(control.points[2].x_m - 40) < 1e-8)
      assert.ok(Math.abs(control.points[2].y_m - 30) < 1e-8)
      assert.ok(control.distance_rms_m < 1e-8)

      const clearance = resultValue(await invoke('iac_pipe_clearance', { project_path, minimum_clearance_m: 0.2 }))
      assert.equal(clearance.clash_count, 1)
      const clash = clearance.clashes[0]
      assert.deepEqual([clash.first_network_id, clash.first_pipe_id, clash.second_network_id, clash.second_pipe_id],
        ['storm', 'main-drain', 'sanitary', 'sewer'])
      assert.ok(Math.abs(clash.clearance_m - 0.18528629381632333) < 1e-10)
      const hydraulics = resultValue(await invoke('iac_pipe_hydraulics', {
        project_path, network_id: 'storm', pipe_id: 'main-drain', design_flow_m3_s: 1.3729715497641142,
      }))
      assert.equal(hydraulics.surcharged, false)
      assert.ok(Math.abs(hydraulics.fill_ratio - 0.5) < 1e-6)
      const headloss = resultValue(await invoke('iac_pipe_headloss', {
        project_path, network_id: 'storm', pipe_id: 'main-drain', flow_m3_s: 1,
      }))
      assert.equal(headloss.hazen_williams_c, 130)
      assert.ok(Math.abs(headloss.headloss_m - 0.0796216944296423) < 1e-10)

      const civilOutputs = dirname(fixture)
      const roadPath = join(civilOutputs, 'RoadExchange.iac')
      const corridorPath = join(civilOutputs, 'CorridorDesign.iac')
      const interchangePath = join(civilOutputs, 'InterchangeDesign.iach')
      const gridPath = join(civilOutputs, 'gridded.iac')
      const surveyTinPath = join(civilOutputs, 'survey-tin.iac')
      const surveySourcePath = join(civilOutputs, '..', 'Fixtures', 'SurveySurface.iac')

      const frame = resultValue(await invoke('iac_inspect_frame', { project_path }))
      assert.equal(frame.frame_id, 'engineering-local')
      assert.equal(frame.vertical_datum, 'site-benchmark')
      assert.equal(frame.origin_m.x, 1000)
      assert.ok(Math.abs(frame.yaw_rad - Math.PI / 2) < 1e-12)
      const roadFrame = resultValue(await invoke('iac_inspect_frame', { project_path: roadPath }))
      assert.equal(roadFrame.epsg, 2263)
      assert.equal(roadFrame.vertical_epsg, 6360)
      const road = resultValue(await invoke('iac_inspect_road', { project_path: roadPath, road_id: 'example-highway' }))
      assert.equal(road.road_id, 'example-highway')
      assert.equal(road.parts.length, 2)
      assert.equal(road.parts[0].kind, 'road_segment')
      assert.equal(road.parts[0].spans[0].route_id, 'ramp-route')
      assert.equal(road.parts[0].parent_part_id, 'interchange-area')

      const corridor = resultValue(await invoke('iac_inspect_corridor', { project_path: corridorPath, corridor_id: 'interchange' }))
      assert.equal(corridor.corridor_id, 'interchange')
      assert.equal(corridor.baselines.length, 2)
      assert.equal(corridor.baselines[0].regions[0].pavement_layers.length, 2)
      assert.equal(corridor.baselines[0].regions[0].left_daylight.tin_id, 'daylight-ground')
      const setOut = resultValue(await invoke('iac_set_out_corridor', {
        project_path: corridorPath, corridor_id: 'interchange', baseline_id: 'ramp', distance_m: 5,
      }))
      assert.equal(setOut.region_id, 'merge')
      assert.equal(setOut.points.length, 3)
      assert.deepEqual(setOut.points[1].codes, ['CL'])
      assert.equal(setOut.points[1].x_m, 5)
      const daylight = resultValue(await invoke('iac_corridor_daylight', {
        project_path: corridorPath, corridor_id: 'interchange', baseline_id: 'mainline', distance_m: 5, side: 'left',
      }))
      assert.equal(daylight.status, 'fill')
      assert.equal(daylight.point.z_m, 3)
      assert.equal(daylight.bends.length, 2)
      const explicitDaylight = resultValue(await invoke('iac_corridor_daylight', {
        project_path: corridorPath, corridor_id: 'interchange', baseline_id: 'mainline', distance_m: 5, side: 'left',
        tin_id: 'daylight-ground', cut_grade: 0.5, fill_grade: 1, max_run_m: 6,
      }))
      assert.equal(explicitDaylight.point.offset_m, 5.45)

      const savedStore = join(directory, 'saved.iach')
      const savedProject = resultValue(await invoke('iac_save_project', {
        project_path: corridorPath, output_path: savedStore, output_format: 'iach',
      }))
      assert.equal(savedProject.project_id, 'corridor-example')
      assert.equal(savedProject.format, 'iach')
      assert.ok(existsSync(savedStore))

      const storePath = fixture.endsWith('.iach') ? fixture : join(civilOutputs, 'SurveyCheck.iach')
      const store = resultValue(await invoke('iac_inspect_store', { project_path: storePath }))
      assert.equal(store.storage_version, 2)
      assert.ok(store.schema_version >= 1)
      assert.ok(store.tins.length > 0)
      const vertexPage = resultValue(await invoke('iac_read_tin_page', {
        project_path: storePath, tin_id: 'ramp-priority', dataset: 'vertices', offset: 0, count: 2,
      }))
      assert.equal(vertexPage.rows.length, 2)
      assert.deepEqual(vertexPage.rows[0].slice(0, 1), [2])
      assert.ok(Math.abs(vertexPage.rows[0][1] + 1.74) < 1e-12)
      const trianglePage = resultValue(await invoke('iac_read_tin_page', {
        project_path: storePath, tin_id: 'ramp-priority', dataset: 'triangles', offset: 0, count: 2,
      }))
      assert.deepEqual(trianglePage.rows, [[0, 50, 96], [50, 1, 96]])
      assertInvalid(await invoke('iac_read_tin_page', {
        project_path: storePath, tin_id: 'ramp-priority', dataset: 'vertices', offset: 0, count: 4097,
      }), /4096|rows/u)

      const gridTinPath = join(directory, 'grid-tin.iac')
      const gridTin = resultValue(await invoke('iac_grid_to_tin', {
        project_path: gridPath, grid_id: 'survey-grid', tin_id: 'grid-tin', output_path: gridTinPath,
      }))
      assert.equal(gridTin.tin_id, 'grid-tin')
      assert.equal(gridTin.triangles, 10)
      assert.ok(existsSync(gridTinPath))
      const surveyTinOutput = join(directory, 'survey-ground.iac')
      const surveyTin = resultValue(await invoke('iac_survey_to_tin', {
        project_path: surveySourcePath, definition_id: 'survey-definition', tin_id: 'survey-ground',
        output_path: surveyTinOutput,
      }))
      assert.equal(surveyTin.excluded_points, 3)
      assert.equal(surveyTin.vertices, 21)
      const rebuiltPath = join(directory, 'rebuilt-survey-tin.iac')
      const rebuilt = resultValue(await invoke('iac_rebuild_survey_tin', {
        project_path: surveyTinPath, survey_path: surveySourcePath, tin_id: 'ground', output_path: rebuiltPath,
      }))
      assert.deepEqual(rebuilt.elevations_refreshed, [])
      assert.deepEqual(rebuilt.retriangulated, [])
      assert.equal(rebuilt.triangles, 31)
      const mergedPath = join(directory, 'field-merge.iach')
      const merged = resultValue(await invoke('iac_merge_corridor_tins', {
        project_path: interchangePath, corridor_id: 'interchange',
        source_tin_ids: ['ramp-design', 'main-design'], max_seam_adjustment_m: 6,
        tin_id: 'field-merge', output_path: mergedPath, output_format: 'iach',
      }))
      assert.deepEqual(merged.source_tin_ids, ['ramp-design', 'main-design'])
      assert.ok(merged.triangles > 0)
      assert.ok(existsSync(mergedPath))

      const tinQuery = { project_path, resource: 'tins', limit: 1 }
      const firstTin = resultValue(await invoke('iac_list_project_resources', tinQuery))
      assert.deepEqual(firstTin, { project_id: 'example-road', resource: 'tins', revision: inspected.revision,
        total: 3, items: [{ id: 'ground' }], next_offset: 1 })
      const nextTins = { ...tinQuery, offset: firstTin.next_offset, limit: 64, revision: firstTin.revision }
      const lastTins = resultValue(await invoke('iac_list_project_resources', nextTins))
      assert.equal(lastTins.items[0].id, 'grade')
      assert.equal(lastTins.next_offset, undefined)
      assertInvalid(await invoke('iac_list_project_resources', { ...nextTins, revision: '2' }), /revision changed/u)
      assertInvalid(await invoke('iac_list_project_resources', { ...nextTins, limit: 65 }), /Resource limit/u)

      const [group] = resultValue(await invoke('iac_list_project_resources', { project_path, resource: 'sample_line_groups' })).items
      assert.deepEqual(group, { id: 'mass', route_id: 'main', existing_tin_id: 'ground', design_tin_id: 'grade', line_count: 2 })
      const [profile] = resultValue(await invoke('iac_list_project_resources', { project_path, resource: 'profiles' })).items
      assert.equal(profile.route_id, group.route_id)
      assert.deepEqual(resultValue(await invoke('iac_earthwork', { project_path, group_id: group.id })),
        { method: 'average_end_area', section_count: 2, cut_m3: 12, fill_m3: 12 })
      const terrainVolumes = resultValue(await invoke('iac_tin_earthwork', {
        project_path, existing_tin_id: group.existing_tin_id, design_tin_id: group.design_tin_id,
      }))
      assert.deepEqual([terrainVolumes.common_m2, terrainVolumes.cut_m3, terrainVolumes.fill_m3], [40, 20, 20])
      const massHaul = resultValue(await invoke('iac_mass_haul', { project_path, group_id: group.id }))
      assert.equal(massHaul.intervals.length, 1)
      assert.equal(massHaul.total_cut_m3, 12)
      assert.equal(massHaul.total_fill_m3, 12)
      assert.equal(massHaul.moment_m4, 0)
      assert.deepEqual(massHaul.balance_distances_m, [])

      for (const [name, view, details] of [
        ['iac_plot_plan', 'plan', { route_id: group.route_id, step_m: 2 }],
        ['iac_plot_profile', 'profile', { route_id: group.route_id, profile_id: profile.id, step_m: 2 }],
        ['iac_plot_section', 'cross_section', { group_id: group.id, line_index: 0 }],
      ]) {
        assertInvalid(await invoke(name, { project_path, ...details, plot_path: 'relative.iaxp' }), /absolute local [.]iaxp/u)
        assertInvalid(await invoke(name, { project_path, ...details, plot_path: join(directory, 'drawing.dwg') }), /absolute local [.]iaxp/u)
        const plot_path = join(directory, `图-${view}.iaxp`)
        const { output_path, ...plot } = resultValue(await invoke(name, { project_path, ...details, plot_path }))
        assert.equal(output_path, plot_path)
        assert.equal(plot.view, view)
        assert.equal(plot.revision, inspected.revision)
        assert.ok(plot.polyline_count > 0)
        assert.ok(plot.text_count > 0)
        const bytes = await readFile(plot_path)
        assert.equal(bytes.toString('ascii', 0, 4), 'IAXP')
        assert.deepEqual(resultValue(await invoke('iac_inspect_plot', { plot_path })), plot)
        const dxf_path = join(directory, `图-${view}.dxf`)
        const exported = resultValue(await invoke('iac_export_drawing', { plot_path, output_path: dxf_path }))
        assert.equal(exported.format, 'dxf')
        assert.equal(exported.polylines, plot.polyline_count)
        assert.equal(exported.texts, plot.text_count)
        assert.ok(exported.layers > 0)
        assert.match(await readFile(dxf_path, 'utf8'), /ENTITIES/u)
        assertInvalid(await invoke('iac_export_drawing', { plot_path, output_path: dxf_path }),
          /Could not publish Civil file|File exists/u)
        if (view === 'plan') {
          const dwg_path = join(directory, '图-plan.dwg')
          const dwg = resultValue(await invoke('iac_export_drawing', { plot_path, output_path: dwg_path }))
          assert.equal(dwg.format, 'dwg')
          assert.equal((await readFile(dwg_path)).toString('ascii', 0, 6), 'AC1024')
        }
        assertInvalid(await invoke(name, { project_path, ...details, plot_path }), /Could not publish Civil file|File exists/u)
        assert.deepEqual(await readFile(plot_path), bytes)
      }

      const output_path = join(directory, '道路.ifc')
      const exchange = resultValue(await invoke('iac_export_ifc', { project_path, output_path }))
      assert.equal(exchange.output_path, output_path)
      assert.equal(exchange.schema, 'IFC4X3_ADD2')
      assert.equal(exchange.surfaces, inspected.tins)
      const ifc = await readFile(output_path, 'utf8')
      assert.match(ifc, /FILE_SCHEMA\(\('IFC4X3_ADD2'\)\)/u)
      assert.match(ifc, /IFCTRIANGULATEDIRREGULARNETWORK\(/u)
      assertInvalid(await invoke('iac_export_ifc', { project_path, output_path }), /Could not publish Civil file|File exists/u)
      assert.equal(await readFile(output_path, 'utf8'), ifc)

      await verifyProjectEditing(directory, fixture, invoke, resultValue, assertInvalid)
    } else {
      assert.equal(survey, undefined)
      assert.equal(surveyBatch, undefined)
      assert.equal(terrain, undefined)
      assert.equal(section, undefined)
    }

    const cancellation = new DOMException('Caller canceled', 'AbortError')
    await assert.rejects(tool.execute(args, { signal: AbortSignal.abort(cancellation) }), cancellation)

    const row = [...ctx.loader.entries()].find(entry => entry.options.id === 'iac-alignment')
    assert.ok(row)
    await row.fiber.dispose()
    assert.equal(ctx.tools.get('iac_alignment_evaluate'), undefined)
    assert.equal(ctx.tools.get('iac_alignment_locate_station'), undefined)
    assert.equal(ctx.tools.get('iac_alignment_project_point'), undefined)
    assert.equal(ctx.tools.get('iac_check_survey_point'), undefined)
    assert.equal(ctx.tools.get('iac_check_survey_points'), undefined)
    assert.equal(ctx.tools.get('iac_terrain_sample'), undefined)
    assert.equal(ctx.tools.get('iac_cut_tin_section'), undefined)
    for (const name of projectTools) assert.equal(ctx.tools.get(name), undefined, name)
  } finally {
    await ctx.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})

async function verifyProjectEditing(directory, fixture, invoke, resultValue, assertInvalid) {
  const format = fixture.endsWith('.iach') ? 'iach' : 'iac'
  const emptyPath = join(directory, `新工程.${format}`)
  const designPath = join(directory, `路线设计.${format}`)
  const invalidPath = join(directory, `无效修订.${format}`)
  const frame = { id: 'project-frame', vertical_datum: 'local', origin_m: { x: 15, y: 25, z: 3 } }
  const creation = { project_id: 'new-civil', name: 'Road study', frame, output_path: emptyPath, output_format: format }
  assertInvalid(await invoke('iac_create_project', { ...creation, output_format: undefined }), /output_format/u)
  assertInvalid(await invoke('iac_create_project', { ...creation, output_format: format === 'iach' ? 'iac' : 'iach' }), /match the output_path/u)
  const newlyCreated = resultValue(await invoke('iac_create_project', creation))
  assert.deepEqual(newlyCreated, { project_id: creation.project_id, revision: '1', output_path: emptyPath, format })
  const sourceBytes = await readFile(emptyPath)

  const horizontal = {
    start_x_m: 10, start_y_m: 20, start_heading_rad: 0, start_station_m: 100,
    segments: [{ length_m: 30, curvature_per_m: 0, end_curvature_per_m: 0.01 }],
    station_equations: [{ distance_m: 10, ahead_station_m: 1100, increasing: false }],
  }
  const vertical = { start_distance_m: 0, start_elevation_m: 8, start_grade: 0.1,
    segments: [{ length_m: 30, end_grade: 0.2 }] }
  const route = { id: 'main', alignment: horizontal }
  const profile = { id: 'grade', route_id: route.id, profile: vertical }
  const edit = { project_path: emptyPath, expected_project_id: newlyCreated.project_id, expected_revision: newlyCreated.revision,
    output_path: designPath, output_format: format, routes: [route], profiles: [profile] }
  const saved = resultValue(await invoke('iac_edit_project_alignment', edit))
  assert.deepEqual(saved, { project_id: creation.project_id, revision: '2', output_path: designPath, format })
  const read = { project_path: designPath, route_id: route.id, profile_id: profile.id }
  assert.deepEqual(resultValue(await invoke('iac_read_project_alignment', read)), {
    project_id: creation.project_id, revision: '2', route_id: route.id, profile_id: profile.id,
    alignment: horizontal, profile: vertical,
  })
  const plot = resultValue(await invoke('iac_plot_profile', { ...read, step_m: 2, plot_path: join(directory, '新设计纵断面.iaxp') }))
  assert.equal(plot.revision, '2')

  const revision3 = join(directory, '改坡.iac')
  const changedProfile = { ...vertical, start_elevation_m: 10 }
  const change = { ...edit, project_path: designPath, expected_revision: saved.revision, output_path: revision3,
    output_format: 'iac', routes: undefined, profiles: [{ ...profile, profile: changedProfile }] }
  assert.equal(resultValue(await invoke('iac_edit_project_alignment', change)).revision, '3')
  assert.deepEqual(resultValue(await invoke('iac_read_project_alignment', { ...read, project_path: revision3 })).profile, changedProfile)
  assert.deepEqual(resultValue(await invoke('iac_read_project_alignment', read)).profile, vertical)
  assert.deepEqual(await readFile(emptyPath), sourceBytes)

  assertInvalid(await invoke('iac_edit_project_alignment', { ...change, output_path: invalidPath, output_format: format,
    expected_revision: '1' }), /does not match expected_revision/u)
  assertInvalid(await invoke('iac_edit_project_alignment', { ...edit, output_path: invalidPath,
    expected_project_id: 'another-project' }), /does not match expected_project_id/u)
  assertInvalid(await invoke('iac_edit_project_alignment', { ...edit, output_path: invalidPath, routes: [route, route] }), /Duplicate resource ID/u)
  assertInvalid(await invoke('iac_edit_project_alignment', { ...edit, output_path: invalidPath, routes: undefined }), /Missing resource/u)
  assertInvalid(await invoke('iac_edit_project_alignment', { ...edit, output_path: invalidPath,
    routes: undefined, profiles: undefined }), /at least one route, profile, section template or corridor edit/u)
  await assert.rejects(access(invalidPath), { code: 'ENOENT' })

  const revisionBytes = await readFile(designPath)
  assertInvalid(await invoke('iac_edit_project_alignment', edit), /Could not publish Civil file|File exists/u)
  assert.deepEqual(await readFile(designPath), revisionBytes)

  await verifyCorridorEditing({ directory, fixture, format, emptyPath, route, profile, invoke, resultValue, assertInvalid })
}

async function verifyCorridorEditing({ directory, fixture, format, emptyPath, route, profile, invoke, resultValue, assertInvalid }) {
  const edit = (path, id, revision, name) => ({ project_path: path, expected_project_id: id, expected_revision: revision,
    output_path: join(directory, `${name}.${format}`), output_format: format })
  const elevation = async (project_path, tin_id, x_m, y_m) => {
    const sample = resultValue(await invoke('iac_terrain_sample', { project_path, tin_id, x_m, y_m }))
    assert.equal(sample.covered, true)
    return sample.elevation_m
  }
  const template = { id: 'deck-section', points: [{ offset_m: -1, elevation_m: 0 }, { offset_m: 1, elevation_m: 0 }],
    point_codes: [{ point_index: 0, codes: ['EOP'] }], layers: [{ id: 'wearing', material: 'asphalt', thickness_m: 0.1 }] }
  const region = { id: 'whole', start_distance_m: 0, end_distance_m: 30, section_template_id: template.id,
    layer_thickness: [{ layer_id: 'wearing', distance_m: 0, thickness_m: 0.1 },
      { layer_id: 'wearing', distance_m: 30, thickness_m: 0.5 }] }
  const corridor = { id: 'new-corridor', baselines: [{ id: 'mainline', route_id: route.id, profile_id: profile.id, regions: [region] }] }
  const ready = resultValue(await invoke('iac_edit_project_design', {
    ...edit(emptyPath, 'new-civil', '1', '走廊定义'), routes: [route], profiles: [profile], section_templates: [template], corridors: [corridor],
  }))
  assert.equal(ready.revision, '2')
  const list = resultValue(await invoke('iac_list_project_resources', { project_path: ready.output_path, resource: 'corridors' }))
  assert.deepEqual(list.items, [{ id: corridor.id }])
  const model = resultValue(await invoke('iac_read_project_corridor', { project_path: ready.output_path, corridor_id: corridor.id }))
  assert.deepEqual(model.corridor, corridor)
  assert.deepEqual(model.section_templates, [template])

  const generated = resultValue(await invoke('iac_generate_corridor_tin', {
    ...edit(ready.output_path, ready.project_id, ready.revision, '初始地表'), corridor_id: corridor.id, tin_id: 'road-top', max_step_m: 2,
  }))
  assert.equal(generated.revision, '3')
  assert.ok(generated.triangles > 0)
  const originalElevation = await elevation(generated.output_path, 'road-top', 10, 20)
  assert.equal(originalElevation, 8)
  const nextTemplate = { ...template, points: template.points.map(point => ({ ...point, elevation_m: 0.5 })) }
  const updatedCorridor = structuredClone(corridor)
  updatedCorridor.baselines[0].regions[0].sample_distances_m = [3.5]
  const next = resultValue(await invoke('iac_edit_project_design', {
    ...edit(generated.output_path, generated.project_id, generated.revision, '重算地表'),
    section_templates: [nextTemplate], corridors: [updatedCorridor],
  }))
  assert.equal(next.revision, '4')
  assert.deepEqual(next.rebuilt_tin_ids, ['road-top'])
  assert.equal(await elevation(next.output_path, 'road-top', 10, 20), 8.5)
  assert.equal(await elevation(generated.output_path, 'road-top', 10, 20), originalElevation)

  const layerTin = resultValue(await invoke('iac_generate_corridor_tin', {
    ...edit(next.output_path, next.project_id, next.revision, '层底'), corridor_id: corridor.id, tin_id: 'wearing-bottom',
    max_step_m: 2, layer_id: 'wearing',
  }))
  assert.equal(layerTin.revision, '5')
  for (const distance of [10, 25]) {
    const at = resultValue(await invoke('iac_alignment_evaluate', {
      alignment: route.alignment, queries: [{ distance_m: distance }],
    })).samples[0]
    const top = await elevation(next.output_path, 'road-top', at.x_m, at.y_m)
    const bottom = await elevation(layerTin.output_path, 'wearing-bottom', at.x_m, at.y_m)
    const difference = top - bottom
    const expected = 0.1 + (distance / 30) * 0.4
    assert.ok(Math.abs(difference - expected) < 1e-3,
      `distance ${distance}: top ${top} bottom ${bottom} difference ${difference} expected ${expected}`)
  }

  assertInvalid(await invoke('iac_read_project_alignment', { project_path: fixture, route_id: 'main-route',
    profile_id: 'ramp-profile' }), /belongs to a different route/u)
  const reference = resultValue(await invoke('iac_read_project_alignment', {
    project_path: fixture, route_id: 'main-route', profile_id: 'main-profile',
  }))
  const change = { ...reference.profile, start_elevation_m: reference.profile.start_elevation_m + 0.1 }
  const recalculated = resultValue(await invoke('iac_edit_project_alignment', {
    ...edit(fixture, reference.project_id, reference.revision, '更新互通'),
    profiles: [{ id: 'main-profile', route_id: 'main-route', profile: change }],
  }))
  const rebuilt = recalculated.rebuilt_tin_ids
  for (const [before, after] of [['main-design', 'main-priority'], ['main-design', 'ramp-priority'],
    ['main-pavement', 'wearing-bottom'], ['wearing-bottom', 'base-bottom'], ['shoulder-top', 'shoulder-bottom']]) {
    assert.ok(rebuilt.includes(before) && rebuilt.indexOf(before) < rebuilt.indexOf(after), `${before} before ${after}`)
  }
  assert.ok(!rebuilt.includes('ramp-design'))
  for (const tin of ['main-design', 'main-priority', 'wearing-bottom']) {
    const before = await elevation(fixture, tin, 5, 0)
    const after = await elevation(recalculated.output_path, tin, 5, 0)
    assert.ok(Math.abs(after - before - 0.1) < 1e-9, tin)
  }
  assert.equal(await elevation(recalculated.output_path, 'ramp-design', 5, 2), await elevation(fixture, 'ramp-design', 5, 2))

  const savedCorridor = resultValue(await invoke('iac_read_project_corridor', { project_path: fixture, corridor_id: 'interchange' }))
  const shoulder = savedCorridor.section_templates.find(shape => shape.layers?.some(layer => layer.id === 'left-shoulder'))
  assert.ok(shoulder)
  const removedLayer = { ...shoulder, layers: shoulder.layers.filter(layer => layer.id !== 'left-shoulder') }
  const failedRebuild = edit(fixture, reference.project_id, reference.revision, '重算失败')
  assertInvalid(await invoke('iac_edit_project_design', { ...failedRebuild, section_templates: [removedLayer] }), /Could not rebuild corridor TIN shoulder-top/u)
  await assert.rejects(access(failedRebuild.output_path), { code: 'ENOENT' })

  savedCorridor.corridor.baselines[0].regions[0].left_daylight.tin_id = 'ramp-priority'
  const rejected = edit(fixture, reference.project_id, reference.revision, '循环依赖')
  assertInvalid(await invoke('iac_edit_project_design', { ...rejected, corridors: [savedCorridor.corridor] }), /Cyclic corridor TIN dependencies/u)
  await assert.rejects(access(rejected.output_path), { code: 'ENOENT' })
}
