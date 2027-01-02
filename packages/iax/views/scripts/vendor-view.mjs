#!/usr/bin/env node
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

const SOURCE =
  process.argv[2] ?? process.env.IAX_WASM_VIEWS ?? resolve(root, '..', '..', '..', 'build', 'bin', 'wasm', 'views')
// The 2D page this shared package serves.  The Mining and Civil packages vendor
// their own pages beside their own descriptors.
const VIEWS = ['IaxDrawingView', 'IaxPdfView']
const SUFFIXES = ['.html', '.js', '.wasm', '.data']
const PDF_MODEL_FILES = ['pdf_model_worker.js', 'IaxPdfModelWorker.js', 'IaxPdfModelWorker.wasm']

// Emscripten embeds the build machine's absolute .data path as a cache key and a
// run-dependency name; the loader resolves the data file relative to the page.
function portable(file, body) {
  if (!file.endsWith('.js')) return body
  return Buffer.from(body.toString('utf8')
    .replace(/(var PACKAGE_NAME=")[^"]*\/([^"/\\]+\.data")/gu, '$1$2')
    .replace(/(datafile_)[^"]*?\/([^"/\\]+\.data)/gu, '$1$2'))
}

const target = join(root, 'vendor')
mkdirSync(target, { recursive: true })

let copied = 0
let bytes = 0
for (const file of [...VIEWS.flatMap(view => SUFFIXES.map(suffix => view + suffix)), ...PDF_MODEL_FILES]) {
  const from = join(SOURCE, file)
  if (!existsSync(from)) {
    process.stderr.write(`vendor-views: missing ${from}\n`)
    process.exit(1)
  }
  const body = readFileSync(from)
  if (file.endsWith('.js')) writeFileSync(join(target, file), portable(file, body))
  else copyFileSync(from, join(target, file))
  copied += 1
  bytes += statSync(from).size
}
const pdfjsFrom = join(SOURCE, 'pdfjs')
const pdfjsTo = join(target, 'pdfjs')
if (!existsSync(pdfjsFrom)) {
  process.stderr.write(`vendor-views: missing ${pdfjsFrom}\n`)
  process.exit(1)
}
cpSync(pdfjsFrom, pdfjsTo, { recursive: true })
process.stdout.write(
  `vendor: ${VIEWS.length} view(s), ${copied} file(s), ${(bytes / 1048576).toFixed(1)} MiB + pdfjs -> vendor/\n`,
)
