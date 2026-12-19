import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { after, test } from 'node:test'

import { cleanup, fakeTools, loadToolHost, mkdtemp, packageRoot } from './helpers.mjs'

after(cleanup)

const publisher = await loadToolHost('app-publisher', ['tools', 'publish', 'installer'])
const { name, inject, apply } = publisher.index
const { APP_PUBLISH } = publisher.tools
const { baseExecutableName, resolvePublishSources, publish: publishDirect } = publisher.publish
const {
  appInstallerAssociations, buildInstallerScript, compileInstaller, findMakeNsis, installerIdentity,
} = publisher.installer

/** Mount the plugin the way a profile does, with an optional session seam. */
function mount(config = {}, workingDirectory) {
  const tools = fakeTools()
  const ctx = {
    tools,
    effect: (fn) => fn(),
    inject: (_deps, fn) => fn(workingDirectory === undefined ? {} : { workingDirectory }),
  }
  apply(ctx, config)
  return tools
}

/** Call a tool the way the Harness does: a value, rendered by the definition. */
async function call(tools, toolName, args) {
  const definition = tools.registered.get(toolName)
  assert.ok(definition, `${toolName} is not registered`)
  // Folder-behavior tests opt out of the default Windows installer build via
  // the tool's test-only seam; the installer cases below call it directly.
  const effective = toolName === APP_PUBLISH && args !== null && typeof args === 'object'
    && !('installer' in args) && !('__folderOutput' in args)
    ? { ...args, __folderOutput: true } : args
  const value = await definition.execute(effective, { signal: new AbortController().signal })
  assert.ok(value !== null && typeof value === 'object', `${toolName} must return an object`)
  const blocks = definition.output.render(args, value)
  assert.ok(Array.isArray(blocks) && blocks.length > 0, `${toolName} rendered nothing`)
  return { value, text: blocks[0].text }
}

function writeWorkflow(root, label, manifest = {}) {
  const directory = join(root, label)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify({
    name: label,
    title: `Title ${label}`,
    answers: `Runs ${label}.`,
    version: '1.0.0',
    inputs: { required: [], optional: [] },
    ...manifest,
  }))
  writeFileSync(join(directory, 'workflow.py'), 'def run(**kwargs):\n    return {}\n')
}

/** A minimal PE32 image whose import directory names `imports`. */
function writePe(file, imports) {
  const buffer = Buffer.alloc(0x1400)
  buffer.write('MZ', 0, 'ascii')
  buffer.writeUInt32LE(0x80, 0x3c)
  buffer.write('PE\0\0', 0x80, 'ascii')
  const coff = 0x84
  buffer.writeUInt16LE(0x14c, coff)
  buffer.writeUInt16LE(1, coff + 2)
  buffer.writeUInt16LE(0xe0, coff + 16)
  const optional = coff + 20
  buffer.writeUInt16LE(0x10b, optional)
  buffer.writeUInt32LE(16, optional + 92)
  buffer.writeUInt32LE(0x1000, optional + 96 + 8)
  buffer.writeUInt32LE(0x200, optional + 96 + 12)
  const section = optional + 0xe0
  buffer.write('.idata\0\0', section, 'ascii')
  buffer.writeUInt32LE(0x1000, section + 8)
  buffer.writeUInt32LE(0x1000, section + 12)
  buffer.writeUInt32LE(0x1000, section + 16)
  buffer.writeUInt32LE(0x200, section + 20)
  imports.forEach((name, index) => {
    const at = 0x200 + index * 20
    buffer.writeUInt32LE(0x1080 + index * 8, at)
    buffer.writeUInt32LE(0x1100 + index * 0x40, at + 12)
    buffer.writeUInt32LE(0x1080 + index * 8, at + 16)
    buffer.write(name, 0x300 + index * 0x40, 'ascii')
  })
  writeFileSync(file, buffer)
}

/** A workflow with the acceptance result it was frozen against, under the workspace. */
function acceptedWorkflow(workspace, workflowsRoot, label, checks = [{ id: 'one', assert: 'True' }]) {
  const resultPath = join(workspace, '.iax', 'runs', `run-20261101-120000-${label}`, 'result.json')
  mkdirSync(dirname(resultPath), { recursive: true })
  writeFileSync(resultPath, JSON.stringify({ value: 1, artifacts: [], verdicts: [] }))
  const digest = createHash('sha256').update(readFileSync(resultPath)).digest('hex')
  writeWorkflow(workflowsRoot, label, {
    acceptance: checks.map((check) => check.id),
    acceptance_checks: checks,
    acceptance_evidence: {
      result: { path: relative(workspace, resultPath).split('\\').join('/'), sha256: digest },
      passed: true,
      checks: checks.map((check) => ({
        id: check.id, value: null, threshold: null, pass: true, measured: `assert: ${check.assert}`,
      })),
    },
  })
  return resultPath
}

/** A workspace with two frozen capabilities, and the trees publishing copies. */
function fixture() {
  const root = mkdtemp('iam-app-publisher-')
  const workspace = join(root, 'workspace')
  const workflowsRoot = join(workspace, '.iax', 'workflows')
  mkdirSync(workflowsRoot, { recursive: true })
  writeWorkflow(workflowsRoot, 'orebody-model')
  writeWorkflow(workflowsRoot, 'orebody-report')

  const nativeDirectory = join(root, 'native')
  mkdirSync(nativeDirectory, { recursive: true })
  writeFileSync(join(nativeDirectory, process.platform === 'win32' ? 'IamMining.exe' : 'IamMining'), 'exe')
  writeFileSync(join(nativeDirectory, process.platform === 'win32' ? 'IaxDrawing.exe' : 'IaxDrawing'), 'exe')
  writeFileSync(join(nativeDirectory, 'IAXCoreRuntime.dll'), 'dll')

  const pythonDirectory = join(root, 'python')
  mkdirSync(pythonDirectory, { recursive: true })
  writeFileSync(join(pythonDirectory, 'python.exe'), 'python')

  const algorithmsRoot = join(root, 'algorithms')
  mkdirSync(join(algorithmsRoot, 'iam_algorithms'), { recursive: true })
  writeFileSync(join(algorithmsRoot, 'iam_algorithms', '__init__.py'), '')
  const iamRoot = join(root, 'iam')
  mkdirSync(join(iamRoot, 'iam'), { recursive: true })
  writeFileSync(join(iamRoot, 'iam', '__init__.py'), '')

  const bridgeDirectory = join(root, 'bridge')
  mkdirSync(bridgeDirectory, { recursive: true })
  writeFileSync(join(bridgeDirectory, 'bridge.py'), '# bridge\n')

  return {
    root,
    workspace,
    workflowsRoot,
    config: {
      workspace,
      nativeDir: nativeDirectory,
      python: pythonDirectory,
      algorithms: algorithmsRoot,
      iam: iamRoot,
      bridge: join(bridgeDirectory, 'bridge.py'),
    },
  }
}

test('registers the one publish tool behind the tools registry', () => {
  assert.equal(name, 'iax-app-publisher')
  assert.deepEqual(inject, ['tools'])
  const tools = mount()
  assert.deepEqual([...tools.registered.keys()], [APP_PUBLISH])
  const definition = tools.registered.get(APP_PUBLISH)
  assert.deepEqual(definition.parameters.required, ['out'])
  assert.equal(definition.parameters.properties.base.default, 'mining')
  assert.equal(definition.parameters.properties.installer, undefined)
  assert.equal(definition.parameters.properties.zip, undefined)
  assert.match(definition.description, /outputs only a per-user installer/)
})

test('publishes the selected workflows into a folder the native host reads', async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  const { value, text } = await call(tools, APP_PUBLISH, {
    out: 'dist/mining-workbench',
    workflows: ['orebody-report', 'orebody-model'],
    functions: [],
    title: 'Mine workbench',
  })

  assert.equal(value.ok, true)
  assert.equal(value.workflows.join(','), 'orebody-report,orebody-model')
  const output = value.output
  // Both viewers travel: a result whose type is the other domain's opens with
  // the other program, without asking the user to find one.
  assert.ok(existsSync(join(output, baseExecutableName('mining'))))
  assert.ok(existsSync(join(output, baseExecutableName('drawing'))))
  assert.ok(existsSync(join(output, 'IAXCoreRuntime.dll')))
  assert.ok(existsSync(join(output, 'python', 'vendor', 'iam_algorithms', '__init__.py')))
  assert.ok(existsSync(join(output, 'python-runtime', 'python.exe')))
  assert.ok(existsSync(join(output, 'workspace')))

  const configFile = JSON.parse(readFileSync(join(output, 'iam-app.json'), 'utf8'))
  assert.equal(configFile.title, 'Mine workbench')
  // Selection order is the ribbon order, not the directory's.
  assert.deepEqual(configFile.tabs[0].groups[0].items.map(item => item.workflow),
    ['orebody-report', 'orebody-model'])
  assert.match(text, /published: /)
})

test('asks the user to choose instead of publishing a default selection', async () => {
  const { workspace, workflowsRoot, root, config } = fixture()
  writeWorkflow(workflowsRoot, 'plain')
  writeWorkflow(workflowsRoot, 'draft-model', { status: 'draft' })
  const tools = mount(config, { ensure: async () => workspace })
  const { value, text } = await call(tools, APP_PUBLISH, { out: 'dist/all' })

  assert.equal(value.ok, false)
  assert.equal(value.needs_selection, true)
  // Every directory is offered, and the ones that cannot ship say why.
  assert.deepEqual(value.selection.workflows.map(workflow => workflow.name),
    ['draft-model', 'orebody-model', 'orebody-report', 'plain'])
  assert.deepEqual(value.selection.workflows.map(workflow => workflow.publishable),
    [false, true, true, true])
  assert.deepEqual(value.selection.functions.map(fn => fn.id), ['import-document', 'render-document'])
  assert.match(text, /selection needed/)
  assert.match(text, /orebody-model \(active\)/)
  assert.equal(existsSync(join(workspace, 'dist')), false)

  // Omitting one side is not a decision about it: still a selection request.
  const partial = await call(tools, APP_PUBLISH, {
    out: 'dist/all',
    workflows: ['plain'],
  })
  assert.equal(partial.value.needs_selection, true)
  // An explicit empty pair selects nothing to publish.
  const empty = await call(tools, APP_PUBLISH, {
    out: 'dist/all',
    workflows: [],
    functions: [],
  })
  assert.equal(empty.value.needs_selection, true)
  assert.match(empty.value.refused, /nothing was selected/)
})

test('publishes the explicit selection, grouped by domain', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  writeWorkflow(workflowsRoot, 'plain')
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/all',
    workflows: ['orebody-model', 'orebody-report', 'plain'],
    functions: [],
  })

  assert.equal(value.ok, true)
  assert.deepEqual(value.workflows, ['orebody-model', 'orebody-report', 'plain'])
  const appConfig = JSON.parse(readFileSync(join(value.output, 'iam-app.json'), 'utf8'))
  assert.deepEqual(appConfig.tabs[0].groups.map(group => group.label), ['orebody', '流程'])
})

test('puts the workflows in one group when the caller names it', async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/grouped',
    workflows: ['orebody-model', 'orebody-report'],
    functions: [],
    group: '全部',
  })

  assert.equal(value.ok, true)
  const appConfig = JSON.parse(readFileSync(join(value.output, 'iam-app.json'), 'utf8'))
  assert.deepEqual(appConfig.tabs[0].groups.map(group => group.label), ['全部'])
})

test('refuses a manifest the parameter dialog cannot draw', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  writeWorkflow(workflowsRoot, 'broken-model', {
    inputs: { required: [{ name: 'mode', kind: 'enum', means: 'Pick one.', refused_when: 'None given.' }] },
  })
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/broken',
    workflows: ['broken-model'],
    functions: [],
  })

  assert.equal(value.ok, false)
  assert.match(value.refused, /choices/)
})

test('refuses a draft rather than publishing it, and writes nothing', async () => {
  const { workspace, workflowsRoot, root, config } = fixture()
  writeWorkflow(workflowsRoot, 'draft-model', { status: 'draft' })
  const tools = mount(config, { ensure: async () => workspace })
  const { value, text } = await call(tools, APP_PUBLISH, {
    out: 'dist/app',
    workflows: ['draft-model'],
    functions: [],
  })

  assert.equal(value.ok, false)
  assert.match(value.refused, /draft/i)
  assert.doesNotMatch(text, /published:/)
  assert.equal(existsSync(join(root, 'dist')), false)
})

test('refuses a workflow that declares acceptance checks with no evidence', async () => {
  const { workspace, workflowsRoot, root, config } = fixture()
  writeWorkflow(workflowsRoot, 'unchecked', {
    acceptance: ['one'],
    acceptance_checks: [{ id: 'one', assert: 'True' }],
  })
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/unchecked',
    workflows: ['unchecked'],
    functions: [],
  })
  assert.equal(value.ok, false)
  assert.match(value.refused, /records no acceptance_evidence/)
  assert.equal(existsSync(join(root, 'dist')), false)
})

test('refuses acceptance evidence whose result changed after the freeze', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  const resultPath = acceptedWorkflow(workspace, workflowsRoot, 'orebody-model')
  writeFileSync(resultPath, JSON.stringify({ value: 2, artifacts: [], verdicts: [] }))
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/changed',
    workflows: ['orebody-model'],
    functions: [],
  })
  assert.equal(value.ok, false)
  assert.match(value.refused, /changed after the freeze/)
})

test('publishes a workflow whose acceptance evidence still matches its result', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  acceptedWorkflow(workspace, workflowsRoot, 'orebody-model')
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/accepted',
    workflows: ['orebody-model'],
    functions: [],
  })
  assert.equal(value.ok, true)
  const manifest = JSON.parse(readFileSync(
    join(value.output, 'workflows', 'orebody-model', 'manifest.json'), 'utf8'))
  assert.equal(manifest.acceptance_evidence.passed, true)
  const receipt = JSON.parse(readFileSync(join(value.output, 'publish.json'), 'utf8'))
  assert.deepEqual(receipt.workflows[0].acceptanceEvidence, manifest.acceptance_evidence)
})

test('keeps writes inside the workspace and refuses to replace it', async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })

  const selection = { workflows: ['orebody-model'], functions: [] }
  const escaped = await call(tools, APP_PUBLISH, { ...selection, out: '../outside' })
  assert.equal(escaped.value.ok, false)
  assert.match(escaped.value.refused, /escapes the workspace/i)

  const rootTarget = await call(tools, APP_PUBLISH, { ...selection, out: '.' })
  assert.equal(rootTarget.value.ok, false)
  assert.match(rootTarget.value.refused, /cannot be the workspace itself/i)
})

test('refuses the capability and agent directories, at any depth', async () => {
  // The workflow root lives under `.iax`; allowing a descendant target would
  // let `force` delete the capabilities the publish is reading.
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  for (const out of ['.iax', '.iax/dist', '.iax/workflows', '.agents/cache']) {
    const { value } = await call(tools, APP_PUBLISH, {
      out,
      workflows: ['orebody-model'],
      functions: [],
    })
    assert.equal(value.ok, false, out)
    assert.match(value.refused, /cannot replace/i)
  }
})

test('a failed force publish leaves the previous app untouched', async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  const selection = { workflows: ['orebody-model'], functions: [] }
  const first = await call(tools, APP_PUBLISH, { ...selection, out: 'dist/app' })
  assert.equal(first.value.ok, true)
  const previous = readFileSync(join(first.value.output, 'iam-app.json'), 'utf8')
  // A missing source is refused before staging starts; the already published
  // folder must not be deleted to make room for a build that cannot finish.
  rmSync(join(config.iam, 'iam'), { recursive: true, force: true })
  await assert.rejects(
    () => call(tools, APP_PUBLISH, { ...selection, out: 'dist/app', force: true }),
    /iam package/,
  )
  assert.equal(readFileSync(join(first.value.output, 'iam-app.json'), 'utf8'), previous)
  const leftovers = readdirSync(join(workspace, 'dist')).filter(name => name.includes('.publish-'))
  assert.deepEqual(leftovers, [], 'a failed publish left its staging directory behind')
})

test('carries the capability lock beside the published workflow', async () => {
  const { workspace, config } = fixture()
  const specs = join(workspace, '.iax', 'specs')
  mkdirSync(specs, { recursive: true })
  writeFileSync(join(specs, 'orebody-model.lock.json'), '{"schema":"test"}\n')
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/lock',
    workflows: ['orebody-model'],
    functions: [],
  })
  assert.equal(value.ok, true)
  assert.equal(
    readFileSync(join(value.output, 'workflows', 'orebody-model', 'lock.json'), 'utf8'),
    '{"schema":"test"}\n',
  )
})

test('refuses a program changed after it was frozen', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  const directory = join(workflowsRoot, 'orebody-model')
  const workflow = join(directory, 'workflow.py')
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'))
  manifest.source_sha256 = createHash('sha256')
    .update(readFileSync(workflow, 'utf8').replace(/\r\n?/g, '\n'), 'utf8')
    .digest('hex')
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
  writeFileSync(workflow, 'def run(**kwargs):\n    return {"tampered": True}\n')
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/tampered',
    workflows: ['orebody-model'],
    functions: [],
  })
  assert.equal(value.ok, false)
  assert.match(value.refused, /changed after it was frozen/i)
})

test('refuses while another capability operation holds the workspace lock', async () => {
  const { workspace, config } = fixture()
  const lock = join(workspace, '.iax', 'locks', 'workspace.lock')
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({
    pid: process.pid, purpose: 'freeze', started: Date.now() / 1000,
  }))
  const sources = resolvePublishSources(process.env, {
    nativeDir: config.nativeDir,
    python: config.python,
    algorithms: config.algorithms,
    iam: config.iam,
    bridge: config.bridge,
  })
  assert.throws(() => publishDirect({
    ...sources,
    base: 'mining',
    workflowsRoot: join(workspace, '.iax', 'workflows'),
    outputDirectory: join(workspace, 'dist', 'locked'),
    lockTimeoutMs: 30,
  }), /another capability operation/)
})

test('refuses a job name that is a path, not a workflow directory', async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  await assert.rejects(
    () => tools.registered.get(APP_PUBLISH).execute(
      { out: 'dist/app', workflows: ['../escape'], functions: [] },
      { signal: new AbortController().signal }),
    /not a workflow name/,
  )
})

test('requires force to replace a non-empty output', async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  const selection = { workflows: ['orebody-model'], functions: [] }
  const first = await call(tools, APP_PUBLISH, { ...selection, out: 'dist/app' })
  assert.equal(first.value.ok, true)

  const second = await call(tools, APP_PUBLISH, { ...selection, out: 'dist/app' })
  assert.equal(second.value.ok, false)
  assert.match(second.value.refused, /not empty/i)

  const forced = await call(tools, APP_PUBLISH, { ...selection, out: 'dist/app', force: true })
  assert.equal(forced.value.ok, true)
})

test('treats a runtime whose interpreter sits under bin/ as a portable root', async () => {
  const { root, workspace, config } = fixture()
  const staged = join(root, 'staged-runtime')
  mkdirSync(join(staged, 'bin'), { recursive: true })
  writeFileSync(join(staged, 'bin', 'python.exe'), 'python')

  // The staged runtime the Desktop ships names its interpreter, not its root;
  // copying the bin/ directory alone would leave the stdlib behind.
  const sources = resolvePublishSources({
    IAM_BRIDGE_PYTHON: join(staged, 'bin', 'python.exe'),
    IAM_BRIDGE_SCRIPT: config.bridge,
    IAM_NATIVE_DIR: config.nativeDir,
    IAM_PYTHON_PACKAGE_DIR: config.algorithms,
    IAM_MINING_PYTHON_DIR: config.iam,
  }, {})
  assert.equal(sources.pythonDirectory, staged)

  const tools = mount({ ...config, python: staged }, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/staged',
    workflows: ['orebody-model'],
    functions: [],
  })
  assert.equal(value.ok, true)
  const appConfig = JSON.parse(readFileSync(join(value.output, 'iam-app.json'), 'utf8'))
  assert.equal(appConfig.python, 'python-runtime/bin/python.exe')
  assert.ok(existsSync(join(value.output, 'python-runtime', 'bin', 'python.exe')))
})

test('fails the call when the deployment has no base executable', async () => {
  const { workspace, config } = fixture()
  const empty = join(config.nativeDir, 'missing')
  const tools = mount({ ...config, nativeDir: empty }, { ensure: async () => workspace })
  await assert.rejects(
    () => tools.registered.get(APP_PUBLISH).execute(
      { out: 'dist/app', workflows: ['orebody-model'], functions: [] },
      { signal: new AbortController().signal }),
    /base executable is missing/,
  )
})

/** The native tools the shipped app functions run. */
function addFunctionTools(nativeDirectory) {
  for (const stem of ['IamImportTool', 'IaxDrawingImportTool', 'IaxMiningDataImportTool', 'IamNativeHeadlessMining']) {
    writeFileSync(join(nativeDirectory, process.platform === 'win32' ? `${stem}.exe` : stem), 'exe')
  }
}

test('publishes functional icons and manifest titles for the ribbon', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  addFunctionTools(config.nativeDir)
  writeWorkflow(workflowsRoot, 'assay-import', {
    title: '导入化验数据',
    answers: '读取并转换数据文件。',
  })
  writeWorkflow(workflowsRoot, 'grade-report', {
    title: '品位报告',
    answers: '输出一份报告。',
  })
  writeWorkflow(workflowsRoot, 'plain-thing')
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/icons',
    workflows: ['assay-import', 'grade-report', 'plain-thing'],
    functions: ['import-document', 'render-document'],
  })
  assert.equal(value.ok, true)
  const appConfig = JSON.parse(readFileSync(join(value.output, 'iam-app.json'), 'utf8'))
  const items = appConfig.tabs[0].groups.flatMap(group => group.items)
  const byWorkflow = new Map(items.map(item => [item.workflow, item]))
  assert.equal(byWorkflow.get('assay-import').icon, 'import')
  assert.equal(byWorkflow.get('assay-import').label, '导入化验数据')
  assert.equal(byWorkflow.get('grade-report').icon, 'report')
  assert.equal(byWorkflow.get('plain-thing').icon, 'flow')
  assert.equal(byWorkflow.get('import-document').icon, 'import')
  assert.equal(byWorkflow.get('render-document').icon, 'render')
})

test('publishes app functions as workflows that carry their native tools', async () => {
  const { workspace, config } = fixture()
  addFunctionTools(config.nativeDir)
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/tools',
    workflows: [],
    functions: ['import-document', 'render-document'],
  })

  assert.equal(value.ok, true)
  assert.deepEqual(value.functions, ['import-document', 'render-document'])
  // The explicit empty workflow selection is honored: only functions ship.
  assert.deepEqual(value.workflows, [])
  const output = value.output
  for (const stem of ['IamImportTool', 'IaxDrawingImportTool', 'IaxMiningDataImportTool', 'IamNativeHeadlessMining']) {
    assert.ok(existsSync(join(output, process.platform === 'win32' ? `${stem}.exe` : stem)), stem)
  }
  const program = join(output, 'workflows', 'render-document', 'workflow.py')
  assert.ok(existsSync(program))
  const manifest = JSON.parse(readFileSync(
    join(output, 'workflows', 'render-document', 'manifest.json'), 'utf8'))
  assert.equal(manifest.name, 'render-document')
  // The runtime verifies this hash before running a published workflow.
  assert.equal(
    manifest.source_sha256,
    createHash('sha256').update(readFileSync(program, 'utf8').replace(/\r\n?/g, '\n'), 'utf8').digest('hex'),
  )

  const appConfig = JSON.parse(readFileSync(join(output, 'iam-app.json'), 'utf8'))
  const toolGroup = appConfig.tabs[0].groups.find(group => group.label.zh === '工具')
  assert.ok(toolGroup, 'the functions have their own group')
  assert.deepEqual(toolGroup.items.map(item => item.workflow),
    ['import-document', 'render-document'])
  assert.deepEqual(toolGroup.items.map(item => item.label.zh), ['导入', '渲染'])

  const receipt = JSON.parse(readFileSync(join(output, 'publish.json'), 'utf8'))
  assert.deepEqual(receipt.workflows.map(workflow => workflow.name).sort(),
    ['import-document', 'render-document'])
})

test('publishes functions into a workspace that has no workflows', async () => {
  const { root, config } = fixture()
  addFunctionTools(config.nativeDir)
  const empty = join(root, 'empty-workspace')
  mkdirSync(empty, { recursive: true })
  // The probe only answers a call that carries an agent; pin the deployment
  // workspace so the fixture's own workflows are out of scope.
  const tools = mount({ ...config, workspace: empty })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/functions-only',
    workflows: [],
    functions: ['import-document'],
  })
  assert.equal(value.ok, true)
  assert.deepEqual(value.workflows, [])
  assert.deepEqual(value.functions, ['import-document'])
  assert.ok(existsSync(join(value.output, 'workflows', 'import-document', 'manifest.json')))
})

test('refuses an unknown app function and a missing native tool', async () => {
  const { workspace, config } = fixture()
  addFunctionTools(config.nativeDir)
  const tools = mount(config, { ensure: async () => workspace })
  const unknown = await call(tools, APP_PUBLISH, {
    out: 'dist/x',
    workflows: [],
    functions: ['does-not-exist'],
  })
  assert.equal(unknown.value.ok, false)
  assert.match(unknown.value.refused, /unknown app function/i)

  rmSync(join(config.nativeDir, process.platform === 'win32'
    ? 'IamNativeHeadlessMining.exe' : 'IamNativeHeadlessMining'))
  await assert.rejects(
    () => tools.registered.get(APP_PUBLISH).execute(
      { out: 'dist/x', workflows: [], functions: ['render-document'], __folderOutput: true },
      { signal: new AbortController().signal }),
    /render-document tool/,
  )
})

test('refuses a function whose name a published workflow already uses', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  addFunctionTools(config.nativeDir)
  writeWorkflow(workflowsRoot, 'import-document')
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/collision',
    workflows: ['import-document'],
    functions: ['import-document'],
  })
  assert.equal(value.ok, false)
  assert.match(value.refused, /have the same name/)
})

test('the shipped function programs name products and encode PPM frames', () => {
  const python = process.env.IAX_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
  const probe = spawnSync(python, ['-c', 'import sys'], { encoding: 'utf8' })
  if (probe.status !== 0) return
  const script = [
    'import importlib.util, sys, tempfile',
    'from pathlib import Path',
    'def load(name, path):',
    '    spec = importlib.util.spec_from_file_location(name, path)',
    '    module = importlib.util.module_from_spec(spec)',
    '    spec.loader.exec_module(module)',
    '    return module',
    'render = load("render_wf", sys.argv[1])',
    'ppm = b"P6\\n2 1\\n255\\n" + bytes([1, 2, 3, 4, 5, 6])',
    'png, width, height = render._ppm_to_png(ppm)',
    'assert png[:8] == b"\\x89PNG\\r\\n\\x1a\\n"',
    'assert (width, height) == (2, 1)',
    'try:',
    '    render._ppm_to_png(ppm[:-1])',
    'except render.WorkflowError:',
    '    pass',
    'else:',
    '    raise SystemExit("truncated PPM accepted")',
    'importer = load("import_wf", sys.argv[2])',
    'base = Path(tempfile.mkdtemp())',
    'assert importer._product(base / "a.dmf", "drawing", {})[0].suffix == ".iaxp"',
    'assert importer._product(base / "a.dmf", None, {})[0].suffix == ".iam"',
    'assert importer._product(base / "a.dmb", None, {})[0].suffix == ".iamh"',
    'product, tool, _ = importer._product(base / "a.dwg", "mining", {})',
    'assert product.suffix == ".iaxp" and tool == "IaxDrawingImportTool"',
    'print("ok")',
  ].join('\n')
  const outcome = spawnSync(python, ['-X', 'utf8', '-c', script,
    join(packageRoot('app-publisher'), 'functions', 'render-document', 'workflow.py'),
    join(packageRoot('app-publisher'), 'functions', 'import-document', 'workflow.py'),
  ], {
    encoding: 'utf8',
    // Importing the shipped programs must not litter the package with
    // __pycache__: the files list ships the sources, not build output.
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  })
  assert.equal(outcome.status, 0, outcome.stderr)
})

test('fails the call when the other viewer is missing', async () => {
  // A mining app carries IaxDrawing too: a drawing result opens with it, and
  // publishing without it would leave that result unopenable.
  const { workspace, config } = fixture()
  rmSync(join(config.nativeDir, baseExecutableName('drawing')))
  const tools = mount(config, { ensure: async () => workspace })
  await assert.rejects(
    () => tools.registered.get(APP_PUBLISH).execute(
      { out: 'dist/app', workflows: ['orebody-model'], functions: [] },
      { signal: new AbortController().signal }),
    /drawing viewer is missing/,
  )
})

test('ships only the DLLs the selected executables and dynamic modules need', async () => {
  const { workspace, workflowsRoot, root, config } = fixture()
  rmSync(config.nativeDir, { recursive: true, force: true })
  mkdirSync(config.nativeDir, { recursive: true })
  writePe(join(config.nativeDir, baseExecutableName('mining')), ['shared.dll', 'KERNEL32.dll', 'not-beside.dll'])
  writePe(join(config.nativeDir, baseExecutableName('drawing')), ['shared.dll'])
  writePe(join(config.nativeDir, 'shared.dll'), ['leaf.dll'])
  writePe(join(config.nativeDir, 'leaf.dll'), [])
  writePe(join(config.nativeDir, 'unused.dll'), [])
  writePe(join(config.nativeDir, 'IaxPdf.dll'), [])
  writePe(join(config.nativeDir, 'IAXVulkan.dll'), ['vulkan-dep.dll'])
  writePe(join(config.nativeDir, 'vulkan-dep.dll'), [])
  writePe(join(config.nativeDir, 'native-dep.dll'), [])
  writePe(join(config.algorithms, 'iam_algorithms', '_native.test.pyd'), ['native-dep.dll'])
  const tools = mount({
    ...config,
    fonts: join(root, 'no-fonts'),
    resource: join(root, 'no-resource'),
  }, { ensure: async () => workspace })

  const plain = await call(tools, APP_PUBLISH, {
    out: 'dist/plain',
    workflows: ['orebody-model'],
    functions: [],
  })
  assert.equal(plain.value.ok, true, plain.value.refused ?? plain.value.error)
  assert.deepEqual(
    readdirSync(plain.value.output).filter(name => name.endsWith('.dll')).sort(),
    ['IAXVulkan.dll', 'leaf.dll', 'shared.dll', 'vulkan-dep.dll'],
  )

  // A workflow that imports the algorithm bindings brings their native closure.
  writeWorkflow(workflowsRoot, 'algo-flow')
  writeFileSync(join(workflowsRoot, 'algo-flow', 'workflow.py'),
    'import iam_algorithms\n\ndef run(**kwargs):\n    return {}\n')
  const algo = await call(tools, APP_PUBLISH, {
    out: 'dist/algo',
    workflows: ['algo-flow'],
    functions: [],
  })
  assert.equal(algo.value.ok, true, algo.value.refused ?? algo.value.error)
  assert.deepEqual(
    readdirSync(algo.value.output).filter(name => name.endsWith('.dll')).sort(),
    ['IAXVulkan.dll', 'leaf.dll', 'native-dep.dll', 'shared.dll', 'vulkan-dep.dll'],
  )
})

test('leaves browser fonts and Python development payload out of the published app', async () => {
  const { root, workspace, config } = fixture()
  const resource = join(root, 'resource')
  mkdirSync(join(resource, 'object_icons', 'X1'), { recursive: true })
  mkdirSync(join(resource, 'textures'), { recursive: true })
  mkdirSync(join(resource, 'fonts'), { recursive: true })
  writeFileSync(join(resource, 'object_icons', 'X1', 'mesh.png'), 'png')
  writeFileSync(join(resource, 'textures', 'cube.png'), 'png')
  writeFileSync(join(resource, 'fonts', 'Big.ttf'), 'font')

  const python = join(root, 'python')
  mkdirSync(join(python, 'lib', 'python3.14', '__pycache__'), { recursive: true })
  mkdirSync(join(python, 'lib', 'python3.14', 'test'), { recursive: true })
  mkdirSync(join(python, 'lib', 'python3.14', 'config-3.14'), { recursive: true })
  mkdirSync(join(python, 'lib', 'python3.14', 'lib-dynload'), { recursive: true })
  writeFileSync(join(python, 'lib', 'python3.14', 'keep.py'), 'x = 1\n')
  writeFileSync(join(python, 'lib', 'python3.14', '__pycache__', 'keep.cpython-314.pyc'), 'pyc')
  writeFileSync(join(python, 'lib', 'python3.14', 'test', 'test_x.py'), '')
  writeFileSync(join(python, 'lib', 'python3.14', 'config-3.14', 'Makefile'), '')
  writeFileSync(join(python, 'lib', 'python3.14', 'lib-dynload', '_testcapi.cpython-314.pyd'), 'pyd')
  mkdirSync(join(config.iam, 'iam', '__pycache__'), { recursive: true })
  writeFileSync(join(config.iam, 'iam', '__pycache__', 'x.pyc'), 'pyc')
  mkdirSync(join(config.algorithms, 'iam_algorithms', '__pycache__'), { recursive: true })
  writeFileSync(join(config.algorithms, 'iam_algorithms', '__pycache__', 'x.pyc'), 'pyc')

  const tools = mount({
    ...config,
    fonts: join(root, 'no-fonts'),
    resource,
  }, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/trimmed',
    workflows: ['orebody-model'],
    functions: [],
  })
  assert.equal(value.ok, true, value.refused ?? value.error)
  const output = value.output
  assert.ok(existsSync(join(output, 'resource', 'object_icons', 'X1', 'mesh.png')))
  assert.ok(existsSync(join(output, 'resource', 'textures', 'cube.png')))
  assert.equal(existsSync(join(output, 'resource', 'fonts')), false)
  assert.ok(existsSync(join(output, 'python-runtime', 'lib', 'python3.14', 'keep.py')))
  assert.equal(existsSync(join(output, 'python-runtime', 'lib', 'python3.14', '__pycache__')), false)
  assert.equal(existsSync(join(output, 'python-runtime', 'lib', 'python3.14', 'test')), false)
  assert.equal(existsSync(join(output, 'python-runtime', 'lib', 'python3.14', 'config-3.14')), false)
  assert.equal(
    existsSync(join(output, 'python-runtime', 'lib', 'python3.14', 'lib-dynload', '_testcapi.cpython-314.pyd')),
    false,
  )
  assert.equal(existsSync(join(output, 'python', 'vendor', 'iam', '__pycache__')), false)
  assert.equal(existsSync(join(output, 'python', 'vendor', 'iam_algorithms', '__pycache__')), false)
})

const installerCompiler = process.platform === 'win32' ? findMakeNsis(process.env) : undefined
const installerSkip = process.platform !== 'win32'
  ? 'Windows installer generation runs on Windows'
  : installerCompiler === undefined ? 'NSIS compiler (makensis) is not available' : false

test('builds an installer script that registers each viewer type with its own exe icon', () => {
  const output = join('C:\\work', 'dist', 'mining-workbench')
  const identity = installerIdentity('Mine workbench', output)
  const associations = appInstallerAssociations(identity.appId)
  assert.equal(associations.length, 2)
  assert.notEqual(associations[0].progId, associations[1].progId)
  const script = buildInstallerScript({
    ...identity,
    baseExecutable: 'IamMining.exe',
    associations,
    payloadDirectory: 'C:\\stage\\payload',
    installerPath: 'C:\\stage\\setup.exe',
  })

  assert.match(script, /^Unicode true$/m)
  assert.match(script, /^RequestExecutionLevel user$/m)
  assert.ok(script.includes('InstallDir "$LOCALAPPDATA\\Programs\\Mine workbench"'))
  assert.ok(script.includes('!insertmacro MUI_PAGE_DIRECTORY'))
  // No NSIS plugins: plugin calls extract DLLs into %TEMP%, which fails on a
  // locked-down temp folder before the wizard can start.
  assert.doesNotMatch(script, /[A-Za-z0-9_]+::[A-Za-z0-9_]+/)
  assert.ok(script.includes('File /r "C:\\stage\\payload\\*"'))
  assert.ok(script.includes('WriteUninstaller "$INSTDIR\\Uninstall.exe"'))
  assert.ok(script.includes('CreateShortCut "$DESKTOP\\Mine workbench.lnk" "$INSTDIR\\IamMining.exe"'))

  // Each document extension maps to the viewer that opens it.
  const mining = associations.find(entry => entry.executable === 'IamMining.exe')
  const drawing = associations.find(entry => entry.executable === 'IaxDrawing.exe')
  assert.ok(mining && drawing)
  assert.deepEqual(mining.extensions, ['.iam', '.iamh'])
  assert.deepEqual(drawing.extensions, ['.iaxp'])
  for (const extension of ['.iam', '.iamh']) {
    assert.ok(script.includes(`WriteRegStr HKCU "Software\\Classes\\${extension}" "" "${mining.progId}"`))
  }
  assert.ok(script.includes(`WriteRegStr HKCU "Software\\Classes\\.iaxp" "" "${drawing.progId}"`))

  // DefaultIcon uses each executable's own icon resource (index 0), so the
  // file types do not all inherit the base executable's icon.
  assert.ok(script.includes(`WriteRegStr HKCU "Software\\Classes\\${mining.progId}\\DefaultIcon" "" '"$INSTDIR\\IamMining.exe",0'`))
  assert.ok(script.includes(`WriteRegStr HKCU "Software\\Classes\\${drawing.progId}\\DefaultIcon" "" '"$INSTDIR\\IaxDrawing.exe",0'`))
  assert.ok(script.includes(`WriteRegStr HKCU "Software\\Classes\\${mining.progId}\\shell\\open\\command" "" '"$INSTDIR\\IamMining.exe" "%1"'`))
  assert.ok(script.includes(`WriteRegStr HKCU "Software\\Classes\\${drawing.progId}\\shell\\open\\command" "" '"$INSTDIR\\IaxDrawing.exe" "%1"'`))
  // The uninstaller only removes associations that still point into this install.
  assert.ok(script.includes(`\${If} $0 == '"$INSTDIR\\IamMining.exe" "%1"'`))
  assert.ok(script.includes(`DeleteRegKey HKCU "Software\\Classes\\${mining.progId}"`))
})

test('compiles a setup installer that installs to the chosen folder and registers and removes viewer associations', { skip: installerSkip }, () => {
  const root = mkdtemp('iap-installer-e2e-')
  const payload = join(root, 'payload')
  mkdirSync(payload, { recursive: true })
  writeFileSync(join(payload, 'IamMining.exe'), 'mining')
  writeFileSync(join(payload, 'IaxDrawing.exe'), 'drawing')
  writeFileSync(join(payload, 'iam-app.json'), '{}\n')
  const title = `Iap Test ${randomUUID().slice(0, 8)}`
  const identity = installerIdentity(title, join(root, 'dist', 'app'))
  const associations = appInstallerAssociations(identity.appId)
  const mining = associations.find(entry => entry.executable === 'IamMining.exe')
  const drawing = associations.find(entry => entry.executable === 'IaxDrawing.exe')
  const guid = randomUUID().replaceAll('-', '').slice(0, 12)
  const classesKey = `Software\\IAPTests\\${guid}\\Classes`
  const uninstallKey = `Software\\IAPTests\\${guid}\\Uninstall`
  const installerPath = join(root, 'setup.exe')
  const installDir = join(root, 'chosen-install')
  const readRegistry = (queries) => {
    const lines = ['[Console]::OutputEncoding=[Text.Encoding]::UTF8', '$r=[ordered]@{}']
    queries.forEach(([key, name], index) => {
      lines.push(
        `$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(${JSON.stringify(key)})`,
        `$v=if($null -eq $k){$null}else{$k.GetValue(${JSON.stringify(name)})}`,
        `$r['${index}']=if($null -eq $v){'__missing__'}else{[string]$v}`,
      )
    })
    lines.push('$r | ConvertTo-Json -Compress')
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', lines.join('; ')], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const parsed = JSON.parse(result.stdout.trim())
    return Array.isArray(parsed) ? parsed : Object.values(parsed)
  }
  try {
    compileInstaller({
      ...identity,
      baseExecutable: 'IamMining.exe',
      associations,
      payloadDirectory: payload,
      installerPath,
      classesKey,
      uninstallKey,
    }, installerCompiler)
    assert.ok(existsSync(installerPath))

    const install = spawnSync(installerPath, ['/S', `/D=${installDir}`], { encoding: 'utf8', windowsHide: true })
    assert.equal(install.status, 0, install.stderr)
    assert.equal(readFileSync(join(installDir, 'IamMining.exe'), 'utf8'), 'mining')
    assert.equal(readFileSync(join(installDir, 'IaxDrawing.exe'), 'utf8'), 'drawing')
    const installed = readRegistry([
      [`${classesKey}\\${mining.progId}\\DefaultIcon`, ''],
      [`${classesKey}\\${drawing.progId}\\DefaultIcon`, ''],
      [`${classesKey}\\${mining.progId}\\shell\\open\\command`, ''],
      [`${classesKey}\\${drawing.progId}\\shell\\open\\command`, ''],
      [`${classesKey}\\.iam`, ''],
      [`${classesKey}\\.iamh`, ''],
      [`${classesKey}\\.iaxp`, ''],
      [uninstallKey, 'InstallLocation'],
    ])
    assert.deepEqual(installed, [
      `"${join(installDir, 'IamMining.exe')}",0`,
      `"${join(installDir, 'IaxDrawing.exe')}",0`,
      `"${join(installDir, 'IamMining.exe')}" "%1"`,
      `"${join(installDir, 'IaxDrawing.exe')}" "%1"`,
      mining.progId,
      mining.progId,
      drawing.progId,
      installDir,
    ])

    const uninstall = spawnSync(join(installDir, 'Uninstall.exe'), ['/S'], { encoding: 'utf8', windowsHide: true })
    assert.equal(uninstall.status, 0, uninstall.stderr)
    const deadline = Date.now() + 15_000
    while (existsSync(installDir) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    assert.equal(existsSync(installDir), false, 'uninstall left the application directory')
    assert.deepEqual(readRegistry([
      [`${classesKey}\\${mining.progId}`, ''],
      [`${classesKey}\\${drawing.progId}`, ''],
      [`${classesKey}\\.iam`, ''],
      [`${classesKey}\\.iaxp`, ''],
      [uninstallKey, 'InstallLocation'],
    ]), ['__missing__', '__missing__', '__missing__', '__missing__', '__missing__'])
  }
  finally {
    spawnSync('reg.exe', ['delete', `HKCU\\Software\\IAPTests\\${guid}`, '/f'], { windowsHide: true })
    rmSync(installDir, { recursive: true, force: true })
    const desktop = join(process.env.USERPROFILE ?? '', 'Desktop', `${title}.lnk`)
    const startMenu = join(process.env.APPDATA ?? '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', title)
    rmSync(desktop, { force: true })
    rmSync(startMenu, { recursive: true, force: true })
  }
})

test('publishes only a Windows setup executable by default', { skip: installerSkip }, async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  const definition = tools.registered.get(APP_PUBLISH)
  mkdirSync(join(workspace, 'dist'), { recursive: true })
  writeFileSync(join(workspace, 'dist', 'with-installer.zip'), 'stale portable archive')
  const value = await definition.execute(
    { out: 'dist/with-installer', workflows: ['orebody-model'], functions: [] },
    { signal: new AbortController().signal },
  )
  assert.equal(value.ok, true)
  assert.equal(value.installer, join(workspace, 'dist', 'with-installer-setup.exe'))
  assert.equal(value.output, value.installer)
  assert.equal(value.config, undefined)
  assert.equal(value.zip, undefined)
  assert.ok(existsSync(value.installer))
  assert.equal(existsSync(join(workspace, 'dist', 'with-installer')), false)
  assert.equal(existsSync(join(workspace, 'dist', 'with-installer.zip')), false)
  assert.deepEqual(readdirSync(join(workspace, 'dist')), ['with-installer-setup.exe'])
  const block = definition.output.render({}, value)[0].text
  assert.match(block, /installer: /)
  assert.doesNotMatch(block, /config: /)
})

test('refuses legacy folder or zip switches without compiling a second installer', async () => {
  const { workspace, root, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  const definition = tools.registered.get(APP_PUBLISH)
  for (const legacy of [{ installer: false }, { zip: true }, { installer: false, zip: true }]) {
    const value = await definition.execute(
      { out: 'dist/legacy', workflows: ['orebody-model'], functions: [], ...legacy },
      { signal: new AbortController().signal },
    )
    assert.equal(value.ok, false)
    assert.match(value.refused, /installer|folder|zip/)
  }
  assert.equal(existsSync(join(root, 'dist', 'legacy')), false)
  assert.equal(existsSync(join(root, 'dist', 'legacy-setup.exe')), false)
})

test('refuses zip alongside the installer-only output', { skip: installerSkip }, () => {
  const { workspace, config } = fixture()
  const sources = resolvePublishSources(process.env, {
    nativeDir: config.nativeDir,
    python: config.python,
    algorithms: config.algorithms,
    iam: config.iam,
    bridge: config.bridge,
  })
  assert.throws(() => publishDirect({
    ...sources,
    base: 'mining',
    workflowsRoot: join(workspace, '.iax', 'workflows'),
    outputDirectory: join(workspace, 'dist', 'zip-and-installer'),
    workflowNames: ['orebody-model'],
    functions: [],
    installer: true,
    zip: true,
  }), /zip/)
})
