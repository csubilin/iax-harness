import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { catalogToolNames, catalogTools, createAlgorithmSession } from '../lib/index.js'

const signal = new AbortController().signal

const entries = [
  {
    id: 'iac.earthwork',
    operation: 'earthwork',
    call_kind: 'direct',
    python_direct: 'iac_algorithms.direct.iac__earthwork',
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

test('the catalog names its tools from the prefix', () => {
  assert.deepEqual(catalogToolNames('iac'), {
    search: 'iac_algorithm_search',
    describe: 'iac_algorithm_describe',
    run: 'iac_algorithm_run',
    handle: 'iac_algorithm_handle',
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
  assert.equal(all.entries[0].call_kind, 'direct')
  assert.equal(all.entries[0].python_direct, 'iac_algorithms.direct.iac__earthwork')
  assert.equal(all.entries[0].execution, 'iac_algorithm_run')
  assert.equal(all.entries[1].call_kind, null)
  assert.equal(all.entries[1].python_direct, null)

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

  const unknown = await describe.execute({ id: 'nope' }, { signal })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.algorithm, 'nope')
  assert.match(unknown.refused, /Unknown algorithm id "nope"/u)
  assert.match(unknown.refused, /iac_algorithm_search/u)

  const typo = await describe.execute({ id: 'iac.earthwrk' }, { signal })
  assert.match(typo.refused, /Nearest: .*iac\.earthwork/u)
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

test('the handle tool delegates open, close and document', async () => {
  const calls = []
  const catalog = catalogTools(domain({
    handle: async (action, payload) => {
      calls.push({ action, payload })
      return { action, ...payload }
    },
  }))
  const handle = byName(catalog, 'iac_algorithm_handle')
  assert.deepEqual(await handle.execute({ action: 'open', path: 'road.iac' }, { signal }),
    { action: 'open', path: 'road.iac' })
  assert.deepEqual(await handle.execute({ action: 'open', document: { id: 'p' } }, { signal }),
    { action: 'open', document: { id: 'p' } })
  assert.deepEqual(await handle.execute({ action: 'close', handle: '1' }, { signal }),
    { action: 'close', handle: '1' })
  assert.deepEqual(await handle.execute({ action: 'document', handle: '1' }, { signal }),
    { action: 'document', handle: '1' })
  assert.deepEqual(calls.map(call => call.action), ['open', 'open', 'close', 'document'])
  await assert.rejects(handle.execute({ action: 'open' }, { signal }), /exactly one/u)
  await assert.rejects(handle.execute({ action: 'open', path: 'a', document: {} }, { signal }), /exactly one/u)
  await assert.rejects(handle.execute({ action: 'close' }, { signal }), /needs a handle/u)
  await assert.rejects(handle.execute({ action: 'nope' }, { signal }), /Unknown handle action/u)
})

test('a domain without handles registers three tools', () => {
  assert.deepEqual(catalogTools(domain()).map(tool => tool.name),
    ['iac_algorithm_search', 'iac_algorithm_describe', 'iac_algorithm_run'])
})

const python = process.env.IAX_PYTHON ?? process.env.PYTHON
  ?? (process.platform === 'win32' ? 'python' : 'python3')
const skipBridge = spawnSync(python, ['-V'], { encoding: 'utf8' }).status === 0
  ? false
  : `no Python interpreter (${python})`
const bridge = fileURLToPath(new URL('../python/bridge.py', import.meta.url))

/** A fake domain package: four entries covering direct, invoke and legacy routes. */
function fakePackage() {
  const root = mkdtempSync(join(tmpdir(), 'iax-catalog-'))
  const packageDir = join(root, 'iac_algorithms')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, '__init__.py'), [
    'import time',
    '',
    'class IacError(Exception):',
    '    status = 2',
    '',
    'class Refusal(Exception):',
    '    status = 3',
    '',
    'class Library:',
    '    def __init__(self, providers=None):',
    '        self._catalog = {',
    "            'catalog_version': 1, 'algorithm_version': 1, 'abi_version': 1,",
    "            'algorithms': [",
    "                {'id': 'iac.sample.run', 'operation': 'inspect', 'call_kind': 'direct',",
    "                 'python_direct': 'iac_algorithms.direct.iac__sample__run', 'inputs': []},",
    "                {'id': 'iac.sample.invoke', 'call_kind': 'invoke', 'inputs': []},",
    "                {'id': 'iac.sample.legacy', 'inputs': []},",
    "                {'id': 'iac.sample.refuse', 'call_kind': 'direct',",
    "                 'python_direct': 'iac_algorithms.direct.iac__sample__refuse', 'inputs': []},",
    '            ],',
    '        }',
    '',
    '    @property',
    '    def catalog(self):',
    '        return self._catalog',
    '',
    '    def describe(self, algorithm_id):',
    "        for entry in self._catalog['algorithms']:",
    "            if entry['id'] == algorithm_id:",
    '                return entry',
    "        raise IacError('unknown id')",
    '',
    '    def invoke(self, algorithm_id, arguments=None, **kwargs):',
    "        return {'route': 'invoke', 'algorithm': algorithm_id, 'arguments': arguments}",
    '',
    'class CivilProject:',
    '    def __init__(self, path):',
    '        self._path = path',
    '        self.closed = False',
    '',
    '    @staticmethod',
    '    def from_file(path):',
    '        return CivilProject(path)',
    '',
    '    def inspect(self, **arguments):',
    "        if arguments.get('slow'):",
    '            time.sleep(1)',
    "        return {'route': 'handle', 'path': self._path, 'arguments': arguments}",
    '',
    '    def close(self):',
    '        self.closed = True',
    '',
  ].join('\n'))
  writeFileSync(join(packageDir, 'direct.py'), [
    'from . import Refusal',
    '',
    'def iac__sample__run(**arguments):',
    "    return {'route': 'direct', 'arguments': arguments}",
    '',
    'def iac__sample__refuse(**arguments):',
    "    raise Refusal('not today')",
    '',
  ].join('\n'))
  return root
}

function runBridge(root, id, arguments_) {
  const result = spawnSync(python, ['-X', 'utf8', bridge, 'invoke', '--domain', 'iac', '--id', id], {
    encoding: 'utf8',
    input: JSON.stringify({ arguments: arguments_ }),
    env: { ...process.env, IAC_PYTHON_PACKAGE_DIR: root, PYTHONIOENCODING: 'utf-8' },
  })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test('the bridge runs a direct entry through its generated function', { skip: skipBridge }, () => {
  const root = fakePackage()
  try {
    const args = { value: 2, project: { levels: [] }, points: [[0, 0, 0]] }
    const value = runBridge(root, 'iac.sample.run', args)
    assert.equal(value.route, 'direct')
    assert.deepEqual(value.arguments, args)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the bridge falls back to Library.invoke for invoke and legacy entries', { skip: skipBridge }, () => {
  const root = fakePackage()
  try {
    for (const id of ['iac.sample.invoke', 'iac.sample.legacy']) {
      const value = runBridge(root, id, { value: 2 })
      assert.equal(value.route, 'invoke')
      assert.equal(value.algorithm, id)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a status-3 refusal from a direct entry is a value', { skip: skipBridge }, () => {
  const root = fakePackage()
  try {
    assert.deepEqual(runBridge(root, 'iac.sample.refuse', {}),
      { ok: false, status: 3, refused: 'not today' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('serve keeps a project handle alive for a later invoke', { skip: skipBridge }, () => {
  const root = fakePackage()
  try {
    const requests = [
      { method: 'handle', action: 'open', path: 'road.iac' },
      { method: 'invoke', id: 'iac.sample.run', arguments: { $handle: '1', value: 2 } },
      { method: 'handle', action: 'document', handle: '1' },
      { method: 'handle', action: 'close', handle: '1' },
      { method: 'invoke', id: 'iac.sample.run', arguments: { $handle: '1' } },
      { method: 'handle', action: 'open', document: { id: 'p' } },
      { method: 'invoke', id: 'iac.sample.refuse', arguments: {} },
    ]
    const result = spawnSync(python, ['-X', 'utf8', bridge, 'serve', '--domain', 'iac'], {
      encoding: 'utf8',
      input: requests.map(request => JSON.stringify(request)).join('\n') + '\n',
      env: { ...process.env, IAC_PYTHON_PACKAGE_DIR: root, PYTHONIOENCODING: 'utf-8' },
    })
    assert.equal(result.status, 0, result.stderr)
    const responses = result.stdout.trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(responses[0].value, { handle: '1', path: 'road.iac', closed: false })
    assert.equal(responses[1].value.route, 'handle')
    assert.equal(responses[1].value.path, 'road.iac')
    assert.deepEqual(responses[1].value.arguments, { value: 2 })
    assert.match(responses[2].value.refused, /no document/u)
    assert.deepEqual(responses[3].value, { handle: '1', closed: true })
    assert.match(responses[4].value.refused, /not open/u)
    assert.match(responses[5].value.refused, /file path only/u)
    assert.deepEqual(responses[6].value, { ok: false, status: 3, refused: 'not today' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an open handle is replayed after the process restarts', { skip: skipBridge }, async () => {
  const root = fakePackage()
  const session = createAlgorithmSession({ domain: 'iac', python, packageDir: root, timeoutMs: 150 })
  try {
    const opened = await session.handle('open', { path: 'road.iac' }, signal)
    assert.equal(opened.handle, 'h1')
    await assert.rejects(
      session.invoke('iac.sample.run', { $handle: opened.handle, slow: true }, signal),
      /did not finish/u,
    )
    const value = await session.invoke('iac.sample.run', { $handle: opened.handle }, signal)
    assert.equal(value.route, 'handle')
    assert.deepEqual(value.arguments, {})
  } finally {
    session.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
