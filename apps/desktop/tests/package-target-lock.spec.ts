import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { acquirePackagingLock } from '../scripts/package-target.ts'

const roots: string[] = []

function lockRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-packaging-lock-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('holds a target until its run finishes', () => {
  const root = lockRoot()
  const release = acquirePackagingLock(root)
  expect(() => acquirePackagingLock(root)).toThrow(/another packaging run holds/u)
  release()
  acquirePackagingLock(root)()
})

it('reclaims a lock left by a process that is gone', () => {
  const root = lockRoot()
  writeFileSync(join(root, 'packaging.lock'), '999999999\n')
  const release = acquirePackagingLock(root)
  expect(readFileSync(join(root, 'packaging.lock'), 'utf8')).toBe(`${process.pid}\n`)
  release()
})
