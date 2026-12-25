import assert from 'node:assert/strict'
import { after, test } from 'node:test'

import { apply } from '../lib/index.js'

const packageDir = process.env.IAC_PYTHON_PACKAGE_DIR
const python = process.env.IAX_PYTHON
const fixture = process.env.IAC_FIXTURE
const enabled = Boolean(packageDir && python)
const reason = 'Set IAC_PYTHON_PACKAGE_DIR and IAX_PYTHON to the built Python package and its interpreter.'
const signal = new AbortController().signal
const disposers = []

function mounted(config = {}) {
  const tools = new Map()
  apply({
    tools: { register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name) } },
    effect: factory => { disposers.push(factory()) },
  }, { packageDir, python, legacyTools: true, ...config })
  return tools
}

after(() => {
  for (const dispose of disposers) dispose()
})

test('the bridge registers the four catalog tools', () => {
  const tools = mounted({ packageDir: undefined, python: undefined })
  assert.deepEqual([...tools.keys()].sort(), [
    'iac_algorithm_describe',
    'iac_algorithm_handle',
    'iac_algorithm_run',
    'iac_algorithm_search',
  ])
})

test('search and describe read the merged Civil catalog', { skip: !enabled && reason }, async () => {
  const tools = mounted()
  const search = tools.get('iac_algorithm_search')
  const describe = tools.get('iac_algorithm_describe')
  const run = tools.get('iac_algorithm_run')

  const all = await search.execute({}, { signal })
  assert.ok(all.total >= 44, `the catalog has ${all.total} entries`)
  assert.ok(all.entries.some(entry => entry.id === 'iac.alignment.evaluate'))
  assert.ok(all.entries.every(entry => entry.call_kind === 'direct'), 'direct is the default route')
  assert.ok(all.entries.every(entry => typeof entry.python_direct === 'string'))

  const earthwork = await search.execute({ query: 'earthwork volumes' }, { signal })
  assert.ok(earthwork.entries.some(entry => entry.id === 'iac.earthwork.volumes'))

  const described = await describe.execute({ id: 'iac.earthwork.volumes' }, { signal })
  assert.equal(described.operation, 'earthwork')
  assert.equal(described.call_kind, 'direct')
  assert.match(described.python_direct, /^iac_algorithms\.direct\./u)
  assert.equal(typeof described.catalog_version, 'number')
  assert.equal(typeof described.algorithm_version, 'number')
  assert.ok(described.arguments, 'the fixed operation argument schema is joined')
  assert.ok(described.result, 'the fixed operation result schema is joined')

  assert.ok(all.entries.every(entry => typeof entry.operation === 'string'))
  const describedUnknown = await describe.execute({ id: 'iac.nope' }, { signal })
  assert.equal(describedUnknown.ok, false)
  assert.match(describedUnknown.refused, /Unknown algorithm id/u)

  const unknown = await run.execute({ id: 'iac.nope' }, { signal })
  assert.equal(unknown.ok, false)
  assert.match(unknown.refused, /Unknown algorithm id/u)

  const missing = await run.execute({ id: 'iac.earthwork.volumes' }, { signal })
  assert.equal(missing.ok, false)
  assert.equal(missing.needs_input, true)
  assert.ok(missing.questions.some(question => question.parameter === 'project_path'))
  assert.ok(missing.questions.every(question => typeof question.kind === 'string' && question.means))
})

test('run invokes a real Civil operation and preserves the 64-bit revision', { skip: !enabled && reason }, async () => {
  if (fixture === undefined || fixture === '') {
    return // The run path is the only part that needs a project fixture.
  }
  const run = mounted().get('iac_algorithm_run')
  const value = await run.execute({ id: 'iac.project.inspect', arguments: { project_path: fixture } }, { signal })
  assert.equal(typeof value.revision, 'string')
})

test('a project handle serves a later operation and survives between calls', { skip: !enabled && reason }, async (t) => {
  if (fixture === undefined || fixture === '') {
    return t.skip('Set IAC_FIXTURE to a Civil project file to exercise handles.')
  }
  const tools = mounted()
  const handle = tools.get('iac_algorithm_handle')
  const run = tools.get('iac_algorithm_run')
  const opened = await handle.execute({ action: 'open', path: fixture }, { signal })
  assert.equal(opened.closed, false)
  assert.equal(opened.path, fixture)
  try {
    const inspected = await run.execute({
      id: 'iac.project.inspect',
      arguments: { $handle: opened.handle },
    }, { signal })
    assert.equal(inspected.project_id, 'example-road')
    assert.equal(typeof inspected.revision, 'string', 'the 64-bit revision is restored')
  } finally {
    const closed = await handle.execute({ action: 'close', handle: opened.handle }, { signal })
    assert.equal(closed.closed, true)
  }
  const afterClose = await run.execute({
    id: 'iac.project.inspect',
    arguments: { $handle: opened.handle },
  }, { signal })
  assert.equal(afterClose.ok, false)
  assert.match(afterClose.refused, /not open/u)
})
