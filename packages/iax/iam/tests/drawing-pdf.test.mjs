import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'

import { cleanup, fakeTools, loadToolHost, mkdtemp, pluginRoot } from './helpers.mjs'

after(cleanup)

const importPlugin = await loadToolHost('import')
const tools = fakeTools()
importPlugin.index.apply({ tools })

test('the import plugin exposes independent DWG, DXF and PDF import/export tools', () => {
  assert.deepEqual([...tools.registered.keys()].sort(),
    ['describe_drawing', 'export_dwg', 'export_dxf', 'export_mine', 'export_pdf', 'export_report',
      'iam_drawing_stats', 'import_dwg', 'import_dxf', 'import_mine', 'import_pdf'])
})

test('import_pdf offers a PDF page and names the product beside the source', () => {
  const tool = tools.registered.get('import_pdf')
  assert.equal(tool.parameters.properties.page.type, 'integer')
  assert.equal(tool.parameters.properties.textAsGeometry.type, 'boolean')
  assert.equal(tool.presentCall({ source: 'D:/data/plan.pdf' }).title,
    'IaxPdfTool --import D:/data/plan.pdf --out D:/data/plan.iaxp')
})

test('import_dwg and import_dxf are independent format tools', () => {
  const dwg = tools.registered.get('import_dwg')
  const dxf = tools.registered.get('import_dxf')
  assert.equal(dwg.presentCall({ source: 'D:/data/plan.dwg' }).title,
    'IaxDwgTool --import D:/data/plan.dwg --out D:/data/plan.iaxp')
  assert.equal(dxf.presentCall({ source: 'D:/data/plan.dxf' }).title,
    'IaxDxfTool --import D:/data/plan.dxf --out D:/data/plan.iaxp')
})

test('export_dwg and export_dxf write beside the .iaxp and name their own tools', () => {
  const dwg = tools.registered.get('export_dwg')
  const dxf = tools.registered.get('export_dxf')
  assert.deepEqual(dwg.parameters.required, ['source'])
  assert.equal(dwg.presentCall({ source: 'D:/data/plan.iaxp' }).title,
    'IaxDwgTool --export D:/data/plan.iaxp --out D:/data/plan.dwg')
  assert.equal(dxf.presentCall({ source: 'D:/data/plan.iaxp' }).title,
    'IaxDxfTool --export D:/data/plan.iaxp --out D:/data/plan.dxf')
})

test('export_pdf writes the PDF beside the .iaxp unless out says otherwise', () => {
  const tool = tools.registered.get('export_pdf')
  assert.deepEqual(tool.parameters.required, ['source'])
  assert.equal(tool.presentCall({ source: 'D:/data/plan.iaxp' }).title,
    'IaxPdfTool --export-pdf D:/data/plan.iaxp --out D:/data/plan.pdf')
  assert.equal(tool.presentCall({ source: 'D:/data/plan.iaxp', out: 'D:/out/sheet.pdf' }).title,
    'IaxPdfTool --export-pdf D:/data/plan.iaxp --out D:/out/sheet.pdf')
})

test('export_pdf offers 3D model groups and rejects malformed ones before running', async () => {
  const tool = tools.registered.get('export_pdf')
  const threeD = tool.parameters.properties.threeD
  assert.equal(threeD.type, 'array')
  assert.deepEqual(threeD.items.required, ['source', 'models'])
  assert.equal(threeD.items.properties.models.items.type, 'string')
  assert.equal(threeD.items.properties.page.type, 'integer')
  assert.equal(threeD.items.properties.rect.items.type, 'number')
  const exec = { signal: new AbortController().signal }
  await assert.rejects(
    () => tool.execute({ source: 'D:/data/plan.iaxp', threeD: [{ source: 'D:/data/mine.iam', models: [] }] }, exec),
    /models/)
  await assert.rejects(
    () => tool.execute({ source: 'D:/data/plan.iaxp', threeD: [{ source: 'D:/data/mine.iam', models: ['orebody'], page: 0 }] }, exec),
    /page/)
  await assert.rejects(
    () => tool.execute({ source: 'D:/data/plan.iaxp', threeD: [{ source: 'D:/data/mine.iam', models: ['orebody'], rect: [0, 0, 0, 10] }] }, exec),
    /rect/)
})


const platformRoot = process.env.IAX_PLATFORM_ROOT ?? resolve(pluginRoot, '../../../../IAX')
const nativeDirectory = [
  'build/exe/win-native',
  'build/bin/linux-native',
  'build/exe/linux-native',
].map(path => resolve(platformRoot, path)).find(path => existsSync(path))
const dwgFixture = resolve(platformRoot, 'DwgFile/Tests/MiningPlotRoundTrip/fixtures/foreign-body.dwg')

test('import_dwg and the Drawing export tools run as real native processes',
  { skip: nativeDirectory === undefined || !existsSync(dwgFixture), timeout: 20_000 }, async () => {
    const directory = mkdtemp('iam-drawing-tools-')
    const iaxp = join(directory, 'converted.iaxp')
    const exec = { signal: new AbortController().signal }
    const imported = await tools.registered.get('import_dwg').execute({ source: dwgFixture, out: iaxp }, exec)
    assert.equal(imported.ok, true, imported.stderr)
    assert.ok(existsSync(iaxp))
    for (const format of ['dwg', 'dxf']) {
      const exported = await tools.registered.get(`export_${format}`).execute({ source: iaxp }, exec)
      assert.equal(exported.ok, true, exported.stderr)
      assert.ok(existsSync(join(directory, `converted.${format}`)), exported.stderr)
    }
  })
