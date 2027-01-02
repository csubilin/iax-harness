import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import yaml from 'js-yaml'
import { packageRoot } from './helpers.mjs'

// A row whose package the bundle does not depend on loads as a missing plugin
// in every fresh profile, and the Desktop closure silently drops its tarball.
const iaxRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const iamRoot = join(iaxRoot, 'iam')
const bundleRoot = resolve(iaxRoot, '..', 'bundle')

for (const name of ['iam', 'iax', 'iac', 'iaa']) {
  test(`the ${name} bundle patch only inserts packages the bundle installs`, () => {
    const bundle = join(bundleRoot, name)
    const manifest = JSON.parse(readFileSync(join(bundle, 'package.json'), 'utf8'))
    const patch = yaml.load(readFileSync(join(bundle, 'cordis.patch.yml'), 'utf8'))
    const rows = patch.flatMap(entry => entry?.insert ?? []).map(row => row.name).filter(name => typeof name === 'string')
    assert.ok(rows.length > 0)
    for (const row of rows) {
      assert.ok(manifest.dependencies?.[row] !== undefined, `${row} is inserted by ${name}'s cordis.patch.yml but not a bundle dependency`)
    }
  })
}

// The host build writes lib/*.js before packing, so a files list that names one
// entry file silently drops every sibling the entry imports: the plugin then
// fails to load only in an installer, never in the checkout.
test('every IAX package ships the modules its entry imports', () => {
  const manifests = [iamRoot, iaxRoot].flatMap(root => readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => join(root, entry.name, 'package.json'))
    .filter(path => existsSync(path)))
  for (const name of ['iam', 'iax', 'iac', 'iaa']) manifests.push(join(bundleRoot, name, 'package.json'))
  for (const manifestPath of manifests) {
    const directory = dirname(manifestPath)
    const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (typeof pkg.main !== 'string') continue
    const entry = join(directory, pkg.main)
    if (!existsSync(entry)) continue
    const files = Array.isArray(pkg.files) ? pkg.files : []
    for (const match of readFileSync(entry, 'utf8').matchAll(/from\s+['"]\.\/([^'"]+)['"]/gu)) {
      const imported = posix.join(dirname(pkg.main.replaceAll('\\', '/')), match[1])
      const shipped = files.some(file => file === imported || imported.startsWith(`${file}/`))
      assert.ok(shipped, `${pkg.name} ships ${pkg.main} but not ./${match[1]}`)
    }
  }
})

// The Python half is not imported, so the check above cannot see it: a missing
// apply_edit.py is a plugin that works in the checkout and refuses every
// declarative edit in an installer, and the forge cannot scaffold without its
// templates.
test('the IAX packages ship every Python file and data tree their halves run', () => {
  const expected = [
    ['mining-repository', ['python/repository.py', 'python/apply_edit.py', 'python/vendor']],
    ['capability-forge', ['python/capability.py', 'templates', 'schemas']],
    ['app-publisher', ['functions/**/*.py', 'functions/**/manifest.json']],
    ['algorithm-catalog', ['python/bridge.py']],
    ['algorithm-bridge', ['python/bridge.py', 'python/geometry_jobs.py']],
  ]
  for (const [packageName, entries] of expected) {
    const pkg = JSON.parse(readFileSync(join(packageRoot(packageName), 'package.json'), 'utf8'))
    for (const entry of entries) {
      assert.ok(pkg.files.includes(entry), `${packageName} does not ship ${entry}`)
    }
  }
})
