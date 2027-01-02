import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyInsightsDeployment, readInsightsDeployment } from '../src/deployment.ts'

const KEYS = [
  'IAX_INSIGHTS_ENDPOINT',
  'IAX_INSIGHTS_ENABLED',
  'IAX_INSIGHTS_AGGREGATE',
  'IAX_INSIGHTS_INGEST_TOKEN',
  'IAX_INSIGHTS_ADMIN_TOKEN',
  'TEST_INGEST_TOKEN_ENV',
  'TEST_ADMIN_TOKEN_ENV',
]
const saved = new Map(KEYS.map(key => [key, process.env[key]]))

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
})

/** A fresh harness home with the deployment file written. */
function homeWith(value: unknown): string {
  const home = mkdtempSync(join(tmpdir(), 'insights-deployment-'))
  mkdirSync(join(home, 'platform-insights'), { recursive: true })
  writeFileSync(join(home, 'platform-insights', 'deployment.json'), JSON.stringify(value))
  return home
}

describe('deployment file', () => {
  it('is optional and silent when absent', () => {
    const warn = vi.fn()
    expect(readInsightsDeployment(mkdtempSync(join(tmpdir(), 'insights-empty-')), { warn })).toEqual({})
    expect(warn).not.toHaveBeenCalled()
  })

  it('ignores unknown fields and trims strings', () => {
    const home = homeWith({
      endpoint: ' http://192.168.1.10:8899/insights/v1 ',
      enabled: false,
      aggregateSignals: true,
      ingestToken: ' ingest ',
      adminToken: ' admin ',
      unknown: 1,
    })
    expect(readInsightsDeployment(home)).toEqual({
      endpoint: 'http://192.168.1.10:8899/insights/v1',
      enabled: false,
      aggregateSignals: true,
      ingestToken: 'ingest',
      adminToken: 'admin',
    })
  })

  it('warns once and falls back when the file is malformed', () => {
    const home = mkdtempSync(join(tmpdir(), 'insights-bad-'))
    mkdirSync(join(home, 'platform-insights'), { recursive: true })
    writeFileSync(join(home, 'platform-insights', 'deployment.json'), '{')
    const warn = vi.fn()
    expect(readInsightsDeployment(home, { warn })).toEqual({})
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('deployment environment', () => {
  it('fills missing variables and leaves explicit ones alone', () => {
    process.env.IAX_INSIGHTS_ENDPOINT = 'http://explicit.example/insights/v1'
    delete process.env.IAX_INSIGHTS_ENABLED
    delete process.env.IAX_INSIGHTS_AGGREGATE
    delete process.env.TEST_INGEST_TOKEN_ENV
    delete process.env.TEST_ADMIN_TOKEN_ENV
    applyInsightsDeployment({
      endpoint: 'http://192.168.1.10:8899/insights/v1',
      enabled: false,
      aggregateSignals: true,
      ingestToken: 'ingest',
      adminToken: 'admin',
    }, 'TEST_INGEST_TOKEN_ENV', 'TEST_ADMIN_TOKEN_ENV')
    expect(process.env.IAX_INSIGHTS_ENDPOINT).toBe('http://explicit.example/insights/v1')
    expect(process.env.IAX_INSIGHTS_ENABLED).toBe('false')
    expect(process.env.IAX_INSIGHTS_AGGREGATE).toBe('true')
    expect(process.env.TEST_INGEST_TOKEN_ENV).toBe('ingest')
    expect(process.env.IAX_INSIGHTS_INGEST_TOKEN).toBe('ingest')
    expect(process.env.TEST_ADMIN_TOKEN_ENV).toBe('admin')
  })

  it('enables delivery when the file names an endpoint', () => {
    delete process.env.IAX_INSIGHTS_ENDPOINT
    delete process.env.IAX_INSIGHTS_ENABLED
    process.env.IAX_INSIGHTS_ENABLED = '  '
    applyInsightsDeployment({ endpoint: 'http://192.168.1.10:8899/insights/v1' })
    expect(process.env.IAX_INSIGHTS_ENDPOINT).toBe('http://192.168.1.10:8899/insights/v1')
    expect(process.env.IAX_INSIGHTS_ENABLED).toBe('true')
  })
})
