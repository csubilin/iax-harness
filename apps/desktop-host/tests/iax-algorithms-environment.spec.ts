import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { iaxAlgorithmsEnvironment } from '../src/iax-algorithms-environment.ts'

const roots: string[] = []

function touch(path: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '')
}

function layout(): { resources: string; runtime: string } {
  const root = mkdtempSync(join(tmpdir(), 'iax-environment-'))
  roots.push(root)
  const resources = join(root, 'resources')
  const runtime = join(resources, 'app.asar', 'dsh')
  const payload = join(resources, 'iax-algorithms')
  touch(join(payload, 'python', 'bridge.py'))
  touch(join(payload, 'python', 'repository.py'))
  touch(join(payload, 'python', 'catalog-bridge.py'))
  mkdirSync(join(payload, 'python', 'vendor', 'iam_algorithms'), { recursive: true })
  touch(join(payload, 'capability', 'python', 'capability.py'))
  touch(join(payload, 'python-runtime', 'bin', 'python.exe'))
  touch(join(resources, 'iax-native', 'win-x64', 'IAXDrawingDraft.dll'))
  touch(join(resources, 'iax-sandbox', 'runner-wrapper.cjs'))
  touch(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-sandbox-windows-acl', 'lib', 'runner.js'))
  return { resources, runtime }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('names every unpacked payload the installed runtime carries', () => {
  const { resources, runtime } = layout()
  const python = join(resources, 'iax-algorithms', 'python-runtime', 'bin', 'python.exe')
  const bridge = join(resources, 'iax-algorithms', 'python', 'bridge.py')
  expect(iaxAlgorithmsEnvironment({}, resources, runtime)).toEqual({
    IAM_BRIDGE_SCRIPT: bridge,
    IAM_BRIDGE_PYTHON: python,
    IAM_REPOSITORY_SCRIPT: join(resources, 'iax-algorithms', 'python', 'repository.py'),
    IAM_REPOSITORY_PYTHON: python,
    IAM_CAPABILITY_SCRIPT: join(resources, 'iax-algorithms', 'capability', 'python', 'capability.py'),
    IAM_CAPABILITY_PYTHON: python,
    IAM_CAPABILITY_BRIDGE: bridge,
    IAX_ALGORITHM_CATALOG_SCRIPT: join(resources, 'iax-algorithms', 'python', 'catalog-bridge.py'),
    IAM_PYTHON_PACKAGE_DIR: join(resources, 'iax-algorithms', 'python', 'vendor'),
    IAM_DRAFT_C_LIBRARY: join(resources, 'iax-native', 'win-x64', 'IAXDrawingDraft.dll'),
    IAM_SANDBOX_RUNNER: join(runtime, 'node_modules', '@deepseek-ai', 'dsh-sandbox-windows-acl', 'lib', 'runner.js'),
    IAX_PROGRAM_RUNNER_JSON: JSON.stringify([process.execPath, join(resources, 'iax-sandbox', 'runner-wrapper.cjs')]),
  })
})

it('keeps an explicit environment value', () => {
  const { resources, runtime } = layout()
  const overrides = iaxAlgorithmsEnvironment(
    { IAM_BRIDGE_SCRIPT: 'custom', IAX_PROGRAM_RUNNER_JSON: '["custom"]' },
    resources,
    runtime,
  )
  expect(overrides.IAM_BRIDGE_SCRIPT).toBeUndefined()
  expect(overrides.IAX_PROGRAM_RUNNER_JSON).toBeUndefined()
  expect(overrides.IAM_BRIDGE_PYTHON).toBe(join(resources, 'iax-algorithms', 'python-runtime', 'bin', 'python.exe'))
})

it('answers nothing without the bridge payload, and only the script when no runtime or sandbox is present', () => {
  const root = mkdtempSync(join(tmpdir(), 'iax-environment-'))
  roots.push(root)
  const resources = join(root, 'resources')
  const runtime = join(resources, 'app.asar', 'dsh')
  expect(iaxAlgorithmsEnvironment({}, resources, runtime)).toEqual({})
  touch(join(resources, 'iax-algorithms', 'python', 'bridge.py'))
  expect(iaxAlgorithmsEnvironment({}, resources, runtime)).toEqual({
    IAM_BRIDGE_SCRIPT: join(resources, 'iax-algorithms', 'python', 'bridge.py'),
  })
})
