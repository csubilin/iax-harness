import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

import { mkdtemp, pluginRoot } from './helpers.mjs'

const python = process.env.IAX_PYTHON ?? process.env.PYTHON
  ?? (process.platform === 'win32' ? 'python' : 'python3')
const available = spawnSync(python, ['-V'], { encoding: 'utf8' }).status === 0
const skip = !available && `no Python interpreter (${python})`
const bridge = join(pluginRoot, 'algorithm-bridge', 'python', 'bridge.py')

/**
 * A fake `iam_algorithms` package.
 *
 * It exposes only the public surface the bridge is allowed to use: `algorithms`
 * and `result_schema`. There is deliberately no `_by_id`, so a private lookup
 * fails this test instead of passing until the next binding change.
 */
function fakePackage() {
  const root = mkdtemp('iam-fake-')
  const packageDir = join(root, 'iam_algorithms')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, '__init__.py'), [
    'class Library:',
    '    catalog_version = 1',
    '    algorithm_version = 1',
    '    abi_version = 1',
    '    algorithm_count = 4',
    '    algorithms = [',
    "        {'id': 'test.echo', 'operation': 'test', 'backend': 'iam', 'call_kind': 'invoke',",
    "         'inputs': [{'name': 'value', 'type': 'string', 'required': True}],",
    "         'result_schema': 'test.echo.v1', 'invoke_enabled': True},",
    "        {'id': 'test.direct', 'operation': 'test', 'backend': 'iam', 'call_kind': 'direct',",
    "         'python_direct': 'iam_algorithms.fake.double',",
    "         'inputs': [{'name': 'n', 'type': 'number', 'required': True}],",
    "         'result_schema': 'test.direct.v1', 'invoke_enabled': False},",
    "        {'id': 'test.native', 'operation': 'test', 'backend': 'iam', 'call_kind': 'direct',",
    "         'python_direct': 'iam_algorithms.fake.explode',",
    "         'inputs': [], 'result_schema': 'test.native.v1', 'invoke_enabled': False},",
    "        {'id': 'test.disabled', 'operation': 'test', 'backend': 'iam', 'call_kind': 'invoke',",
    "         'inputs': [], 'result_schema': 'test.disabled.v1', 'invoke_enabled': False},",
    '    ]',
    '    def invoke(self, id, **arguments):',
    "        return {'representation': 'test', 'id': id, 'value': arguments}",
    '    def result_schema(self, id):',
    "        return {'type': 'object'}",
    '    def discover(self, query=None, backend=None):',
    '        return self.algorithms',
    '',
  ].join('\n'))
  writeFileSync(join(packageDir, 'fake.py'), [
    'def double(n):',
    "    return {'representation': 'test', 'value': n * 2}",
    '',
    'def explode():',
    "    raise AttributeError(\"'str' object has no attribute 'metadata'\")",
    '',
  ].join('\n'))
  return root
}

function run(verb, args = []) {
  const result = spawnSync(python, ['-X', 'utf8', bridge, verb, ...args], {
    encoding: 'utf8',
    env: { ...process.env, IAM_PYTHON_PACKAGE_DIR: fakePackage(), PYTHONIOENCODING: 'utf-8' },
  })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test('a built-in invoke entry runs directly by id', { skip }, () => {
  const value = run('algorithm-run', ['--id', 'test.echo', '--arguments', '{"value":"x"}'])
  assert.equal(value.ok, true)
  assert.equal(value.algorithm, 'test.echo')
  assert.equal(value.algorithm_source, 'builtin')
  assert.deepEqual(value.result.value, { value: 'x' })
  assert.equal(value.corpus.schema, 'iax.model-corpus/1')
  assert.deepEqual(value.corpus.source, { kind: 'algorithm', id: 'test.echo' })
  assert.equal(typeof value.corpus.summary, 'string')
  assert.equal(value.corpus.metrics.representation, 'test')
  assert.equal(value.corpus.metrics.value.value, 'x')
})

test('a built-in direct entry imports python_direct and runs', { skip }, () => {
  const value = run('algorithm-run', ['--id', 'test.direct', '--arguments', '{"n":2}'])
  assert.equal(value.ok, true)
  assert.equal(value.result.value, 4)
})

test('a native-argument failure is a refusal naming iam_program_run', { skip }, () => {
  const value = run('algorithm-run', ['--id', 'test.native'])
  assert.equal(value.ok, false)
  assert.match(value.refused, /AttributeError/)
  assert.match(value.refused, /iam_program_run/)
})

test('an invoke entry disabled in the build is refused', { skip }, () => {
  const value = run('algorithm-run', ['--id', 'test.disabled'])
  assert.equal(value.ok, false)
  assert.match(value.refused, /not invokable/)
})

test('a missing required input answers needs_input instead of failing', { skip }, () => {
  const value = run('algorithm-run', ['--id', 'test.echo'])
  assert.equal(value.ok, false)
  assert.equal(value.needs_input, true)
  assert.deepEqual(value.questions.map(question => question.parameter), ['value'])
  assert.equal(value.questions[0].kind, 'string')
})

test('an unknown run and describe id are refusals, not process errors', { skip }, () => {
  const ran = run('algorithm-run', ['--id', 'nope'])
  assert.equal(ran.ok, false)
  assert.match(ran.refused, /no algorithm with this id/u)
  const described = run('describe', ['--id', 'nope'])
  assert.equal(described.ok, false)
  assert.match(described.refused, /no algorithm with id/u)
})

test('describe uses the public catalog surface and reports versions', { skip }, () => {
  const value = run('describe', ['--id', 'test.echo'])
  assert.equal(value.entry.id, 'test.echo')
  assert.equal(value.execution, 'iam_algorithm_run')
  assert.equal(value.catalog_version, 1)
  assert.equal(value.algorithm_version, 1)
  assert.equal(value.abi_version, 1)
  assert.deepEqual(value.corpus, { schema: 'iax.model-corpus/1', projection: 'auto' })
})

test('the corpus projector follows a manifest spec and bounds arrays and paths', { skip }, () => {
  const script = [
    'import importlib.util, json',
    `spec = importlib.util.spec_from_file_location('bridge_under_test', ${JSON.stringify(bridge)})`,
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'corpus = module.project_corpus({'
    + "'answers': 'done',"
    + "'metrics': {'volume': 12.5, 'rings': [[1, 2], [3, 4]], 'nested': {'ok': True}},"
    + "'verdicts': [{'id': 'v', 'pass': True, 'value': 1}],"
    + "'warnings': ['w'],"
    + "'artifacts': [{'role': 'report', 'path': 'C:/private/report.pdf', 'sha256': 'a' * 64, 'bytes': 3}]"
    + "}, {'summary': 'answers', 'metrics': 'metrics', 'findings': 'verdicts', 'warnings': 'warnings', 'artifacts': 'artifacts'}, 'algorithm', 'user.demo')",
    'print(json.dumps(corpus))',
  ].join('\n')
  const result = spawnSync(python, ['-c', script], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const corpus = JSON.parse(result.stdout)
  assert.equal(corpus.schema, 'iax.model-corpus/1')
  assert.deepEqual(corpus.source, { kind: 'algorithm', id: 'user.demo' })
  assert.equal(corpus.summary, 'done')
  assert.equal(corpus.metrics.volume, 12.5)
  assert.deepEqual(corpus.metrics.rings, { length: 2 })
  assert.equal(corpus.metrics.nested.ok, true)
  assert.deepEqual(corpus.findings, [{ id: 'v', pass: true, value: 1 }])
  assert.deepEqual(corpus.warnings, ['w'])
  assert.deepEqual(corpus.artifacts, [{ id: 'a'.repeat(64), role: 'report', sha256: 'a'.repeat(64) }])
  assert.equal(corpus.truncated, true)
  assert.equal(JSON.stringify(corpus).includes('C:/private'), false)
})

test('search routes built-in entries to iam_algorithm_run', { skip }, () => {
  const value = run('search', ['--query', 'test'])
  assert.deepEqual(value.families.map(family => family.operation), ['test'])
  assert.equal(value.families[0].entries.length, 4)
  assert.ok(value.families[0].entries.every(entry => entry.execution === 'iam_algorithm_run'))
})
