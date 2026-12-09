import assert from 'node:assert/strict'
import { test } from 'node:test'

import { catalogToolNames, catalogTools } from '../lib/index.js'

const signal = new AbortController().signal

const entries = [
  {
    id: 'iac.earthwork',
    operation: 'earthwork',
    title: 'Earthwork',
    summary: 'Calculate cut and fill volumes.',
    route: '土方 挖填方',
  },
  {
    id: 'iac.survey.check',
    operation: 'check_survey_point',
    title: 'Survey check',
    summary: 'Check a survey point against the project.',
    route: '测点 验收',
  },
]

const schemas = new Map([
  ['earthwork', {
    arguments: { type: 'object', properties: { group_id: { type: 'string' } } },
    result: { type: 'object', properties: { cut_m3: { type: 'number' } } },
  }],
])

function domain(overrides = {}) {
  const calls = []
  return {
    calls,
    prefix: 'iac',
    async list() { return { entries, catalogVersion: 1, algorithmVersion: 1, abiVersion: 1 } },
    schemas(entry) { return schemas.get(entry.operation) },
    async run(id, args) { calls.push({ id, args }); return { ran: id, args } },
    ...overrides,
  }
}

function byName(definitions, name) {
  const found = definitions.find(candidate => candidate.name === name)
  assert.ok(found, `${name} is registered`)
  return found
}

test('the catalog names its three tools from the prefix', () => {
  assert.deepEqual(catalogToolNames('iac'), {
    search: 'iac_algorithm_search',
    describe: 'iac_algorithm_describe',
    run: 'iac_algorithm_run',
  })
})

test('search requires every word and ranks id hits first', async () => {
  const catalog = catalogTools(domain())
  const search = byName(catalog, 'iac_algorithm_search')

  const all = await search.execute({}, { signal })
  assert.deepEqual(all.entries.map(entry => entry.id), ['iac.earthwork', 'iac.survey.check'])
  assert.equal(all.entries[0].brief, 'Calculate cut and fill volumes.')
  assert.equal(all.entries[0].operation, 'earthwork')
  assert.equal(all.entries[0].route, '土方 挖填方')

  const volumes = await search.execute({ query: 'cut volumes' }, { signal })
  assert.deepEqual(volumes.entries.map(entry => entry.id), ['iac.earthwork'])

  const route = await search.execute({ query: '测点' }, { signal })
  assert.deepEqual(route.entries.map(entry => entry.id), ['iac.survey.check'])

  const byOperation = await search.execute({ operation: 'check_survey_point' }, { signal })
  assert.deepEqual(byOperation.entries.map(entry => entry.id), ['iac.survey.check'])

  const none = await search.execute({ query: 'earthwork missing' }, { signal })
  assert.equal(none.total, 0)
  assert.deepEqual(none.entries, [])
})

test('describe returns the native entry and the fixed operation schemas', async () => {
  const catalog = catalogTools(domain())
  const describe = byName(catalog, 'iac_algorithm_describe')
  const value = await describe.execute({ id: 'iac.earthwork' }, { signal })
  assert.equal(value.id, 'iac.earthwork')
  assert.equal(value.operation, 'earthwork')
  assert.equal(value.summary, 'Calculate cut and fill volumes.')
  assert.equal(value.catalog_version, 1)
  assert.equal(value.algorithm_version, 1)
  assert.equal(value.abi_version, 1)
  assert.deepEqual(value.arguments, schemas.get('earthwork').arguments)
  assert.deepEqual(value.result, schemas.get('earthwork').result)

  await assert.rejects(describe.execute({ id: 'nope' }, { signal }), /Unknown algorithm id "nope"/u)
})

test('run passes the id and operation arguments to the domain', async () => {
  const fake = domain()
  const catalog = catalogTools(fake)
  const run = byName(catalog, 'iac_algorithm_run')
  assert.deepEqual(await run.execute({ id: 'iac.earthwork', arguments: { group_id: 'g' } }, { signal }), {
    ran: 'iac.earthwork',
    args: { group_id: 'g' },
  })
  assert.deepEqual(fake.calls, [{ id: 'iac.earthwork', args: { group_id: 'g' } }])
})
