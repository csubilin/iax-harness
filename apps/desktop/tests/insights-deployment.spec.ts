import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { ensureInsightsDeployment } from '../src/insights-deployment.ts'

const roots: string[] = []

function harnessHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-insights-deployment-'))
  roots.push(root)
  return root
}

const interfaces = {
  loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  ethernet: [{ address: '192.168.1.10', family: 'IPv4', internal: false }],
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('writes the shared-backend deployment file with the detected LAN address and random tokens', () => {
  const path = ensureInsightsDeployment(harnessHome(), interfaces)
  expect(path).toBeDefined()
  const value = JSON.parse(readFileSync(path!, 'utf8')) as Record<string, unknown>
  expect(value).toMatchObject({
    endpoint: 'http://192.168.1.10:8899/insights/v1', enabled: true, aggregateSignals: true,
  })
  expect(value.ingestToken).toMatch(/^[a-f0-9]{64}$/u)
  expect(value.adminToken).toMatch(/^[a-f0-9]{64}$/u)
  expect(value.ingestToken).not.toBe(value.adminToken)
})

it('falls back to loopback when no external IPv4 address exists', () => {
  const path = ensureInsightsDeployment(harnessHome(), { loopback: interfaces.loopback })
  expect(path).toBeDefined()
  expect(JSON.parse(readFileSync(path!, 'utf8'))).toMatchObject({ endpoint: 'http://127.0.0.1:8899/insights/v1' })
})

it('does not overwrite an existing deployment file', () => {
  const home = harnessHome()
  mkdirSync(join(home, 'platform-insights'), { recursive: true })
  const path = join(home, 'platform-insights', 'deployment.json')
  writeFileSync(path, '{"endpoint":"http://example.test/insights/v1"}\n')
  expect(ensureInsightsDeployment(home, interfaces)).toBeUndefined()
  expect(readFileSync(path, 'utf8')).toBe('{"endpoint":"http://example.test/insights/v1"}\n')
})
