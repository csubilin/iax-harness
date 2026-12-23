import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

import { resolveMiningImport } from '../import/lib/mining-import-request.js'
import { runNativeToolProcess } from '../import/lib/native-tool-process.js'
import { createMiningExportTool } from '../import/lib/import-and-describe-tools.js'

test('mining export requires explicit paths and format and validates the flags before starting a process', async () => {
  const tool = createMiningExportTool({})
  const request = { source: resolve('mine.iamh'), out: resolve('mine.dmf'), format: 'dimine' }
  const exec = { signal: new AbortController().signal }
  assert.deepEqual(tool.parameters.required, ['source', 'format', 'out'])
  await assert.rejects(() => tool.execute({ ...request, source: 'mine.iamh' }, exec), /source must be an absolute path/)
  await assert.rejects(() => tool.execute({ ...request, out: 'mine.dmf' }, exec), /out must be an absolute file path/)
  await assert.rejects(() => tool.execute({ ...request, format: '--overwrite' }, exec), /invalid format id/)
  await assert.rejects(() => tool.execute({ ...request, allowPartial: 'true' }, exec), /must be a boolean/)
})

test('resolves explicit companions, metadata and block-model options', () => {
  const source = resolve('points.dm')
  const companion = resolve('triangles.dm')
  const request = resolveMiningImport({ source, companion, projectName: '矿山', metresPerUnit: 0.3048 })
  assert.equal(request.kind, 'externalMine')
  assert.equal(request.overwrite, false)
  assert.deepEqual(request.arguments, [
    '--format', 'datamine', '--import', source, '--out', resolve('points.iam'),
    '--companion', companion, '--project-name', '矿山', '--metres-per-unit', '0.3048',
  ])
  assert.throws(() => resolveMiningImport({ source }), /triangle table/)
  assert.throws(() => resolveMiningImport({ source: resolve('lines.STR') }), /choose "micromine" or "surpac"/)
  assert.throws(() => resolveMiningImport({ source: resolve('mines'), sourceMode: 'directory' }), /explicit format/)
  assert.throws(() => resolveMiningImport({
    source: resolve('a.blk'), additionalSources: [resolve('surface.3dm')], out: resolve('mixed.iamh'),
  }), /out must end in .iam/)
  assert.equal(resolveMiningImport({ source: resolve('a.blk'), batchRows: 127 }).output, resolve('a.iamh'))
  assert.equal(resolveMiningImport({ source: resolve('a.dmf'), part: 'drawing' }).output, resolve('a.iaxp'))
})

test('publishes at most one concurrent result and preserves the product on failure', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'iax-import-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const out = join(directory, 'mine.iam')
  const mock = join(directory, 'importer.cjs')
  writeFileSync(mock, `
    const fs = require('node:fs')
    const path = require('node:path')
    const [mode, , out] = process.argv.slice(2)
    fs.writeFileSync(out, mode)
    fs.writeFileSync(out + '.report', 'kind=miningData\\r\\ncells=5\\r\\n')
    fs.writeFileSync(path.join(path.dirname(out), 'image.bmp'), 'pixels')
    setTimeout(() => process.exit(mode === 'fail' ? 1 : 0), 40)
  `)
  const run = (mode, overwrite = false) => runNativeToolProcess({
    executablePath: process.execPath,
    commandArguments: [mock, mode, '--out', out],
    conversionOutputPath: out,
    overwrite,
    timeoutMs: 5000,
  })
  const concurrent = await Promise.allSettled([run('first'), run('second')])
  assert.deepEqual(concurrent.map(entry => entry.status).sort(), ['fulfilled', 'rejected'])
  assert.deepEqual(concurrent.find(entry => entry.status === 'fulfilled').value.conversionReport,
    { kind: 'miningData', cells: 5 })
  assert.match(concurrent.find(entry => entry.status === 'rejected').reason.message, /already exists/)
  const before = readFileSync(out, 'utf8')
  assert.match(before, /^(first|second)$/)
  const failed = await run('fail', true)
  assert.equal(failed.ok, false)
  assert.equal(readFileSync(out, 'utf8'), before)
  assert.equal(readFileSync(join(directory, 'image.bmp'), 'utf8'), 'pixels')
  assert.deepEqual(readdirSync(directory).sort(), ['image.bmp', 'importer.cjs', 'mine.iam'])
})
