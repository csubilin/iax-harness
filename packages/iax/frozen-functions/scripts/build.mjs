#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const require = createRequire(import.meta.url)

/** Locate the TypeScript compiler from the Harness checkout, as sibling packages do. */
function harnessRoots(from) {
  const roots = process.env.DSH_HARNESS_ROOT ? [process.env.DSH_HARNESS_ROOT] : []
  let dir = from
  for (;;) {
    const parent = dirname(dir)
    if (parent === dir) break
    for (const name of ['iax-harness', 'iam-harness', 'deepseek-harness']) roots.push(resolve(parent, name))
    dir = parent
  }
  return roots
}

function loadTypeScript() {
  const candidates = [
    process.env.DSH_TYPESCRIPT,
    ...harnessRoots(here).map((dir) => resolve(dir, 'node_modules', 'typescript')),
    'typescript',
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      return require(candidate)
    } catch (error) {
      // Try the next root.
    }
  }
  throw new Error(
    'TypeScript not found; set DSH_TYPESCRIPT to a typescript package directory, ' +
      'or DSH_HARNESS_ROOT to the Harness checkout that has one.',
  )
}

const ts = loadTypeScript()

const COMPILER_OPTIONS = {
  target: ts.ScriptTarget.ES2020,
  module: ts.ModuleKind.CommonJS,
  jsx: ts.JsxEmit.ReactJSX,
  esModuleInterop: true,
  allowSyntheticDefaultImports: true,
  sourceMap: false,
}

const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '/index.ts', '/index.tsx']

function resolveRelative(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier)
  for (const extension of EXTENSIONS) {
    const candidate = base + extension
    let found
    try {
      found = readFileSync(candidate)
    } catch (error) {
      // Keep looking.
    }
    if (found !== undefined) return candidate
  }
  throw new Error(`cannot resolve "${specifier}" from ${relative(root, fromFile)}`)
}

function collect(entry) {
  const modules = new Map()
  const pending = [entry]
  while (pending.length > 0) {
    const file = pending.pop()
    if (modules.has(file)) continue
    const source = readFileSync(file, 'utf8')
    const { importedFiles } = ts.preProcessFile(source, true, true)
    const deps = {}
    for (const imported of importedFiles) {
      if (!imported.fileName.startsWith('.')) continue
      const target = resolveRelative(file, imported.fileName)
      deps[imported.fileName] = relative(root, target).split('\\').join('/')
      pending.push(target)
    }
    const output = ts.transpileModule(source, { compilerOptions: COMPILER_OPTIONS, fileName: file })
    modules.set(file, { id: relative(root, file).split('\\').join('/'), code: output.outputText, deps })
  }
  return modules
}

function buildClient() {
  const entry = resolve(root, 'client/index.tsx')
  const modules = collect(entry)
  const entryId = relative(root, entry).split('\\').join('/')
  const packageName = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).name

  const definitions = [...modules.values()]
    .map(
      (module) => `  ${JSON.stringify(module.id)}: {\n` +
        `    deps: ${JSON.stringify(module.deps)},\n` +
        `    factory: function (module, exports, require) {\n${indent(module.code, 6)}\n    },\n  },`,
    )
    .join('\n')

  const body = `var __definitions = {\n${definitions}\n};
var __cache = {};
function __load(id) {
  var cached = __cache[id];
  if (cached) return cached.exports;
  var definition = __definitions[id];
  if (!definition) throw new Error('module ' + id + ' is not in this bundle');
  var module = { exports: {} };
  __cache[id] = module;
  var localRequire = function (specifier) {
    var target = definition.deps[specifier];
    if (target !== undefined) return __load(target);
    return require(specifier);
  };
  definition.factory(module, module.exports, localRequire);
  return module.exports;
}
module.exports = __load(${JSON.stringify(entryId)});
`

  const output = `window.__ModuleLoader__.load({ id: ${JSON.stringify(packageName)}, factory: (require) => {\n` +
    `var module = { exports: {} }; var exports = module.exports;\n${body}` +
    `return module.exports; } });\n`

  write('lib/client.js', output)
  process.stdout.write(`client: ${modules.size} module(s) -> lib/client.js\n`)
}

const HOST_MODULES = [
  'host/index.ts',
  'host/store.ts',
  'host/bridge.ts',
  'host/tools.ts',
  'host/routes.ts',
]

function buildHost() {
  for (const relativePath of HOST_MODULES) {
    const entry = resolve(root, relativePath)
    const source = readFileSync(entry, 'utf8')
    const output = ts.transpileModule(source, {
      compilerOptions: { ...COMPILER_OPTIONS, module: ts.ModuleKind.ESNext },
      fileName: entry,
    })
    write(`lib/${relativePath.slice('host/'.length).replace(/\.ts$/, '.js')}`, output.outputText)
  }
  process.stdout.write(`host: ${HOST_MODULES.length} modules -> lib/\n`)
}

function indent(text, spaces) {
  const pad = ' '.repeat(spaces)
  return text
    .split('\n')
    .map((line) => (line.length === 0 ? line : pad + line))
    .join('\n')
}

function write(relativePath, contents) {
  const target = resolve(root, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, contents)
}

const mode = process.argv[2]
if (mode === 'client') buildClient()
else if (mode === 'host') buildHost()
else {
  process.stderr.write('usage: build.mjs <client|host>\n')
  process.exit(2)
}
