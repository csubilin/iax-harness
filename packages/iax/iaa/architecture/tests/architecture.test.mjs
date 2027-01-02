import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include, { applyEntryPatches, parseEntryYaml, stringifyEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'

const executable = process.env.IAA_PROJECT_TOOL
const fixture = process.env.IAA_FIXTURE
const enabled = Boolean(executable && fixture)

const toolNames = [
  'iaa_describe', 'iaa_list_resources', 'iaa_measure', 'iaa_check_openings', 'iaa_takeoff',
  'iaa_grid_nodes', 'iaa_derive_spaces', 'iaa_get_project', 'iaa_create_project',
  'iaa_update_project', 'iaa_get_properties', 'iaa_get_classifications', 'iaa_schedule',
  'iaa_export_ifc',
]

test('the Architecture plugin registers its tools and queries the native adapter',
  { skip: !enabled && 'Set IAA_PROJECT_TOOL and IAA_FIXTURE.' }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'iaa-architecture-'))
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

      for (const name of toolNames) assert.ok(ctx.tools.get(name), `missing ${name}`)

      async function invoke(name, input) {
        const { results } = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: 'architecture', name, arguments: JSON.stringify(input) }],
          signal: new AbortController().signal,
        })
        return results[0].result
      }
      function value(result) {
        assert.equal(result.isError, false, result.content[0].text)
        return JSON.parse(result.content[0].text)
      }

      const describe = value(await invoke('iaa_describe', { project_path: fixture }))
      assert.equal(describe.project_id, 'example-building')
      assert.equal(describe.revision, 3)
      assert.equal(describe.counts.walls, 6)
      assert.equal(describe.counts.classifications, 2)

      const wall = value(await invoke('iaa_measure', {
        project_path: fixture, kind: 'wall', id: 'w-south',
      }))
      assert.equal(wall.kind, 'wall')
      assert.ok(Math.abs(wall.net_volume_m3 - 7.83) < 1e-9)

      const spaces = value(await invoke('iaa_derive_spaces', {
        project_path: fixture, level_id: 'ground', mode: 'inner_face',
      }))
      assert.equal(spaces.mode, 'inner_face')
      assert.equal(spaces.spaces.length, 1)
      assert.equal(spaces.spaces[0].level_id, 'ground')
      assert.ok(Math.abs(spaces.spaces[0].area_m2 - 55.29) < 1e-9)
      assert.equal(spaces.spaces[0].boundary_status, 'inner_face')
      assert.equal(spaces.spaces[0].boundaries[0].length, 4)
      assert.deepEqual(spaces.spaces[0].holes, [])

      const candidateOpenings = value(await invoke('iaa_check_openings', {
        project: {
          id: 'candidate', frame: { id: 'local' }, levels: [{ id: 'ground' }],
          walls: [{ id: 'w1', level_id: 'ground', start_m: { x: 0, y: 0 },
            end_m: { x: 10, y: 0 }, width_m: 0.2, height_m: 3 }],
          openings: [
            { id: 'outer', wall_id: 'w1', width_m: 7, height_m: 2 },
            { id: 'inner-a', wall_id: 'w1', offset_along_wall_m: 1, width_m: 1, height_m: 2 },
            { id: 'inner-b', wall_id: 'w1', offset_along_wall_m: 4, width_m: 1, height_m: 2 },
            { id: 'touching', wall_id: 'w1', offset_along_wall_m: 7, width_m: 1, height_m: 2 },
          ],
        },
      }))
      assert.equal(candidateOpenings.total, 4)
      assert.deepEqual(candidateOpenings.items.map(item => item.fits),
        [false, false, false, true])

      const classifications = value(await invoke('iaa_get_classifications', {
        project_path: fixture, element_kind: 'opening', element_id: 'door-1',
      }))
      assert.deepEqual(classifications.classifications.map(item => item.code), ['Pr_30_59'])

      const schedule = value(await invoke('iaa_schedule', {
        project_path: fixture, schedule_id: 'sch-walls',
      }))
      assert.equal(schedule.total, 4)
      assert.equal(schedule.rows[0].properties.FireRating, '2h')

      const output = join(directory, 'architecture.ifc')
      const exported = value(await invoke('iaa_export_ifc', {
        project_path: fixture, output_path: output,
      }))
      assert.equal(exported.schema, 'IFC4X3_ADD2')
      assert.ok(existsSync(output))
      assert.match(await readFile(output, 'utf8'), /FILE_SCHEMA\(\('IFC4X3_ADD2'\)\)/u)

      const invalidKind = await invoke('iaa_list_resources', {
        project_path: fixture, kind: 'fixture',
      })
      assert.equal(invalidKind.isError, true)

      const relativePath = await invoke('iaa_describe', { project_path: 'building.iaa' })
      assert.equal(relativePath.isError, true)
    } finally {
      await rm(directory, { recursive: true, force: true })
      await ctx.fiber.dispose()
    }
  })
