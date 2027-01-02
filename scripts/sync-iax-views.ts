/**
 * Copy the IAX wasm view output into the view packages' vendor directories at
 * packaging time, or verify an existing copy against the IAX build.
 *
 * The 2D page belongs to the shared `iax-views` package. Each 3D page belongs
 * to its domain package.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const ROOT = resolve(import.meta.dirname, '..')
const SUFFIXES = ['.html', '.js', '.wasm', '.data']
const VIEWS_VENDOR = join(ROOT, 'packages', 'iax', 'views', 'vendor')
const PDFJS_FILES = ['pdfjs/pdf.min.mjs', 'pdfjs/pdf.worker.min.mjs']
const PDF_MODEL_FILES = ['pdf_model_worker.js', 'IaxPdfModelWorker.js', 'IaxPdfModelWorker.wasm']
const VENDORS = [
  { view: 'IaxDrawingView', directory: VIEWS_VENDOR },
  { view: 'IaxPdfView', directory: VIEWS_VENDOR },
  { view: 'IamMiningView', directory: join(ROOT, 'packages', 'iax', 'iam', 'views', 'vendor') },
  { view: 'IacCivilView', directory: join(ROOT, 'packages', 'iax', 'iac', 'views', 'vendor') },
  { view: 'IaaArchitectureView', directory: join(ROOT, 'packages', 'iax', 'iaa', 'views', 'vendor') },
] as const
const ARTIFACTS = [
  ...VENDORS.flatMap(({ view, directory }) => SUFFIXES.map(suffix => ({ file: view + suffix, directory }))),
  ...PDF_MODEL_FILES.map(file => ({ file, directory: VIEWS_VENDOR })),
]

// Emscripten embeds the build machine's absolute .data path as a cache key and a
// run-dependency name; the loader resolves the data file relative to the page.
function portable(file: string, body: Buffer): Buffer {
  if (!file.endsWith('.js')) return body
  return Buffer.from(body.toString('utf8')
    .replace(/(var PACKAGE_NAME=")[^"]*\/([^"/\\]+\.data")/gu, '$1$2')
    .replace(/(datafile_)[^"]*?\/([^"/\\]+\.data)/gu, '$1$2'))
}

const { values } = parseArgs({
  options: {
    check: { type: 'boolean', default: false },
    source: { type: 'string' },
  },
})
const source = resolve(values.source ?? process.env.IAX_WASM_VIEWS
  ?? join(process.env.IAX_ROOT ?? join(ROOT, '..', 'IAX'), 'build', 'bin', 'wasm', 'views'))

// The vendor copy is C++ build output and is not committed. Packaging refreshes
// it from the IAX build when one is present, and otherwise ships a complete
// local copy; a checkout with neither is the only skip.
if (!existsSync(source)) {
  const absent = [
    ...ARTIFACTS.map(({ file, directory }) => join(directory, file)),
    ...PDFJS_FILES.map(file => join(VIEWS_VENDOR, file)),
  ].filter(file => !existsSync(file))
  if (values.check || absent.length === 0) {
    console.log(`iax views: skipped, no IAX wasm build at ${source}`)
    process.exit(0)
  }
  throw new Error(`iax views: no IAX wasm build at ${source} and vendor/ is missing ${absent.join(', ')}; `
    + 'build the IAX web target or set IAX_WASM_VIEWS')
}
const missing = [...ARTIFACTS.map(({ file }) => file), ...PDFJS_FILES].filter(file => !existsSync(join(source, file)))
if (missing.length > 0) throw new Error(`iax views: ${source} is missing ${missing.join(', ')}`)

if (values.check) {
  const stale = ARTIFACTS.filter(({ file, directory }) => {
    const vendored = join(directory, file)
    return !existsSync(vendored) || !readFileSync(vendored).equals(portable(file, readFileSync(join(source, file))))
  }).map(({ file }) => file)
  for (const file of PDFJS_FILES) {
    const vendored = join(VIEWS_VENDOR, file)
    if (!existsSync(vendored) || !readFileSync(vendored).equals(readFileSync(join(source, file))))
      stale.push(file)
  }
  if (stale.length > 0) {
    throw new Error(`iax views: the vendor copy is stale (${stale.join(', ')}); run pnpm run sync:iax-views`)
  }
  console.log(`iax views: ${String(ARTIFACTS.length)} file(s) match ${source}`)
} else {
  for (const { file, directory } of ARTIFACTS) {
    mkdirSync(directory, { recursive: true })
    const destination = join(directory, file)
    const body = readFileSync(join(source, file))
    if (file.endsWith('.js')) writeFileSync(destination, portable(file, body))
    else copyFileSync(join(source, file), destination)
  }
  cpSync(join(source, 'pdfjs'), join(VIEWS_VENDOR, 'pdfjs'), { recursive: true })
  console.log(`iax views: copied ${String(ARTIFACTS.length)} file(s) and pdfjs from ${source}`)
}
