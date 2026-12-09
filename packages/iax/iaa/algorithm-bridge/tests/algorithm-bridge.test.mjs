import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply } from '../lib/index.js'

const packageDir = process.env.IAA_PYTHON_PACKAGE_DIR
const python = process.env.IAX_PYTHON
const fixture = process.env.IAA_FIXTURE
const enabled = Boolean(packageDir && python)
const reason = 'Set IAA_PYTHON_PACKAGE_DIR and IAX_PYTHON to the built Python package and its interpreter.'
const signal = new AbortController().signal

function mounted(config = {}) {
  const tools = new Map()
  apply({ tools: { register: definition => tools.set(definition.name, definition) } }, { packageDir, python, ...config })
  return tools
}

test('the bridge registers the three catalog tools', () => {
  const tools = mounted({ packageDir: undefined, python: undefined })
  assert.deepEqual([...tools.keys()].sort(), [
    'iaa_algorithm_describe',
    'iaa_algorithm_run',
    'iaa_algorithm_search',
  ])
})

test('search and describe read the Python package catalog', { skip: !enabled && reason }, async () => {
  const tools = mounted()
  const search = tools.get('iaa_algorithm_search')
  const describe = tools.get('iaa_algorithm_describe')
  const run = tools.get('iaa_algorithm_run')

  const all = await search.execute({}, { signal })
  assert.ok(all.total >= 14, `the catalog has ${all.total} entries`)
  assert.ok(all.entries.some(entry => entry.id === 'iaa.takeoff'))

  const takeoff = await search.execute({ query: 'takeoff quantities' }, { signal })
  assert.deepEqual(takeoff.entries.map(entry => entry.id), ['iaa.takeoff'])

  const described = await describe.execute({ id: 'iaa.takeoff' }, { signal })
  assert.equal(described.operation, 'takeoff')
  assert.equal(typeof described.catalog_version, 'number')
  assert.equal(typeof described.algorithm_version, 'number')
  assert.ok(described.arguments, 'the fixed operation argument schema is joined')
  assert.ok(described.result, 'the fixed operation result schema is joined')

  assert.ok(all.entries.every(entry => typeof entry.operation === 'string'))
  await assert.rejects(describe.execute({ id: 'iaa.nope' }, { signal }), /Unknown algorithm id/u)

  const unknown = await run.execute({ id: 'iaa.nope' }, { signal })
  assert.equal(unknown.ok, false)
  assert.match(unknown.refused, /Unknown algorithm id/u)

  const missing = await run.execute({ id: 'iaa.takeoff' }, { signal })
  assert.equal(missing.ok, false)
  assert.equal(missing.needs_input, true)
  assert.deepEqual(missing.questions.map(question => question.parameter), ['project_path'])
  assert.equal(missing.questions[0].kind, 'string')
  assert.ok(missing.questions[0].means)
})

test('run invokes a real Architecture operation', { skip: !enabled && reason }, async () => {
  if (fixture === undefined || fixture === '') {
    return // The run path is the only part that needs a project fixture.
  }
  const run = mounted().get('iaa_algorithm_run')
  const value = await run.execute({ id: 'iaa.project.describe', arguments: { project_path: fixture } }, { signal })
  assert.ok(value.counts, 'the native response has resource counts')
})
