import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include, { applyEntryPatches, parseEntryYaml, stringifyEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'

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
  } finally {
    await ctx.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})
