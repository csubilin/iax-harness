import assert from 'node:assert/strict'
import { after, test } from 'node:test'

import { cleanup, fakeTools, loadToolHost } from './helpers.mjs'

after(cleanup)

const importPlugin = await loadToolHost('import')
const tools = fakeTools()
importPlugin.index.apply({ tools })

test('the import plugin exposes PDF/report export beside the import and drawing tools', () => {
  assert.deepEqual([...tools.registered.keys()].sort(),
    ['describe_drawing', 'export_pdf', 'export_report', 'import_drawing', 'import_mine'])
})

test('import_drawing offers a PDF page and names the product beside the source', () => {
  const tool = tools.registered.get('import_drawing')
  assert.equal(tool.parameters.properties.page.type, 'integer')
  assert.equal(tool.parameters.properties.textAsGeometry.type, 'boolean')
  assert.equal(tool.presentCall({ source: 'D:/data/plan.pdf' }).title,
    'IaxDrawingImportTool --import D:/data/plan.pdf --out D:/data/plan.iaxp')
})

test('export_pdf writes the PDF beside the .iaxp unless out says otherwise', () => {
  const tool = tools.registered.get('export_pdf')
  assert.deepEqual(tool.parameters.required, ['source'])
  assert.equal(tool.presentCall({ source: 'D:/data/plan.iaxp' }).title,
    'IaxDrawingImportTool --export-pdf D:/data/plan.iaxp --out D:/data/plan.pdf')
  assert.equal(tool.presentCall({ source: 'D:/data/plan.iaxp', out: 'D:/out/sheet.pdf' }).title,
    'IaxDrawingImportTool --export-pdf D:/data/plan.iaxp --out D:/out/sheet.pdf')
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
