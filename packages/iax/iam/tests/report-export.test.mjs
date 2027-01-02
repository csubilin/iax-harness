import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'

import { cleanup, fakeTools, loadToolHost, mkdtemp } from './helpers.mjs'

after(cleanup)

const importPlugin = await loadToolHost('import')
const tools = fakeTools()
importPlugin.index.apply({ tools })
const tool = tools.registered.get('export_report')

function writeSpec(directory = mkdtemp('iam-report-spec-')) {
  const spec = join(directory, 'report.json')
  writeFileSync(spec, JSON.stringify({
    schemaVersion: 1,
    metadata: { title: 'Harness native report' },
    blocks: [{ id: 'p', type: 'paragraph', text: '平台原生报告管线' }],
  }))
  return { directory, spec }
}

test('export_report exposes the platform report pipeline and prefers it over DOCX conversion', () => {
  assert.ok(tool, 'export_report is registered')
  assert.deepEqual(tool.parameters.required, ['spec'])
  assert.equal(tool.parameters.properties.docxOnly.type, 'boolean')
  assert.equal(tool.parameters.properties.options.properties.defaultFontPath.type, 'string')
  assert.match(tool.description, /report-document\/v1/)
  assert.match(tool.description, /PREFER this tool/)
  assert.match(tool.description, /do not create a DOCX and convert it/i)
  assert.match(tool.description, /pypdf/)
  assert.equal(tool.presentCall({ spec: 'D:/data/report.json' }).title,
    'IaxReportTool --spec D:/data/report.json --out D:/data/report.pdf')
  assert.equal(tool.presentCall({ spec: 'D:/data/report.json', docx: 'D:/data/report.docx' }).title,
    'IaxReportTool --spec D:/data/report.json --out D:/data/report.pdf --docx D:/data/report.docx')
  assert.equal(tool.presentCall({ spec: 'D:/data/report.json', docxOnly: true }).title,
    'IaxReportTool --docx-only --spec D:/data/report.json --out D:/data/report.docx')
})

test('export_report validates arguments before starting the native tool', async () => {
  const { spec } = writeSpec()
  const exec = { signal: new AbortController().signal }
  await assert.rejects(() => tool.execute({}, exec), /spec/)
  await assert.rejects(() => tool.execute({ spec: 'relative.json' }, exec), /absolute path/)
  await assert.rejects(() => tool.execute({ spec: join(dirname(spec), 'missing.json') }, exec), /no such spec/)
  await assert.rejects(() => tool.execute({ spec, out: 'relative.pdf' }, exec), /"out" must be an absolute path/)
  await assert.rejects(() => tool.execute({ spec, docx: 'relative.docx' }, exec), /"docx" must be an absolute path/)
  await assert.rejects(() => tool.execute({ spec, docxOnly: 'yes' }, exec), /docxOnly/)
  await assert.rejects(() => tool.execute({ spec, docxOnly: true, docx: 'D:/data/report.docx' }, exec),
    /cannot be combined with docxOnly/)
  await assert.rejects(() => tool.execute({ spec, options: { unknown: true } }, exec), /options\.unknown/)
  await assert.rejects(() => tool.execute({ spec, options: { fontSearchPaths: [''] } }, exec), /fontSearchPaths/)
})

test('export_report missing executable error names IAX_REPORT_TOOL', async () => {
  const { spec } = writeSpec()
  const previous = process.env.IAX_REPORT_TOOL
  process.env.IAX_REPORT_TOOL = join(dirname(spec), 'missing-IaxReportTool.exe')
  try {
    await assert.rejects(
      () => tool.execute({ spec }, { signal: new AbortController().signal }),
      /no IaxReportTool.*IAX_REPORT_TOOL/,
    )
  } finally {
    if (previous === undefined) delete process.env.IAX_REPORT_TOOL
    else process.env.IAX_REPORT_TOOL = previous
  }
})

const here = dirname(fileURLToPath(import.meta.url))
const harnessRoot = resolve(here, '..', '..', '..', '..')
const platformRoot = process.env.IAX_PLATFORM_ROOT ?? resolve(harnessRoot, '..', 'IAX')
const toolName = process.platform === 'win32' ? 'IaxReportTool.exe' : 'IaxReportTool'
const nativeReportTool = [
  join(platformRoot, 'build', 'exe', 'win-native', toolName),
  join(platformRoot, 'build', 'bin', 'linux-native', toolName),
].find(candidate => existsSync(candidate))
const nativeFont = join(platformRoot, 'resource', 'fonts', 'HarmonyOS_Sans_SC_GB2312.ttf')
let nativeSkip = false
if (nativeReportTool === undefined)
  nativeSkip = 'IaxReportTool is not built in the sibling IAX checkout'
else if (!existsSync(nativeFont))
  nativeSkip = 'HarmonyOS_Sans_SC_GB2312.ttf is missing'

test('export_report runs the real native pipeline for PDF, DOCX and DOCX-only', { skip: nativeSkip }, async () => {
  const previous = process.env.IAX_REPORT_TOOL
  process.env.IAX_REPORT_TOOL = nativeReportTool
  try {
    const { directory, spec } = writeSpec()
    const exec = { signal: new AbortController().signal }
    const pdf = join(directory, 'report.pdf')
    const docx = join(directory, 'report.docx')
    const outcome = await tool.execute({
      spec, docx,
      options: { defaultFontPath: nativeFont },
    }, exec)
    assert.equal(outcome.ok, true, JSON.stringify(outcome.error ?? outcome))
    assert.equal(outcome.pdf, pdf)
    assert.equal(outcome.docx, docx)
    assert.ok(existsSync(pdf) && existsSync(docx))
    assert.ok(outcome.pdfBytes > 1000 && outcome.pdfPages >= 1)
    assert.equal(outcome.annotations3d, 0)
    assert.equal(outcome.integrityOk, true)
    assert.equal(outcome.result.output_path, pdf)
    assert.equal(outcome.result.docx.ok, true)
    const rendered = tool.output.render({ spec }, outcome)[0].text
    assert.match(rendered, /^ok: /)
    assert.match(rendered, /link: \[report\.pdf\]/)
    assert.match(rendered, /docx: \[report\.docx\]/)

    const onlyDocx = join(directory, 'only.docx')
    const docxOnly = await tool.execute({
      spec, docxOnly: true, out: onlyDocx,
      options: { defaultFontPath: nativeFont },
    }, exec)
    assert.equal(docxOnly.ok, true, JSON.stringify(docxOnly.error ?? docxOnly))
    assert.equal(docxOnly.out, onlyDocx)
    assert.equal(docxOnly.docx, onlyDocx)
    assert.equal(docxOnly.pdf, undefined)
    assert.ok(existsSync(onlyDocx) && docxOnly.docxBytes > 1000)
    assert.equal(docxOnly.result.ok, true)
    assert.equal(docxOnly.result.docx_blocks, 1)
    assert.ok(readFileSync(onlyDocx).length > 1000)
  } finally {
    if (previous === undefined) delete process.env.IAX_REPORT_TOOL
    else process.env.IAX_REPORT_TOOL = previous
  }
})
