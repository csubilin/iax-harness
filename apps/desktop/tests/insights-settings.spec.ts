import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  EMPTY_INSIGHTS_SETTINGS,
  insightsEnvironment,
  readInsightsSettings,
  readInsightsSettingsSync,
  saveInsightsSettings,
  validateInsightsSettings,
} from '../src/insights-settings.ts'

describe('Desktop shared insights settings', () => {
  let directory: string

  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'desktop-insights-')) })
  afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

  it('starts empty when no settings file exists', async () => {
    expect(await readInsightsSettings(directory)).toEqual(EMPTY_INSIGHTS_SETTINGS)
    expect(readInsightsSettingsSync(directory)).toEqual(EMPTY_INSIGHTS_SETTINGS)
    expect(insightsEnvironment(EMPTY_INSIGHTS_SETTINGS)).toEqual({})
  })

  it('round-trips saved settings and strips a trailing slash', async () => {
    await saveInsightsSettings(directory, {
      endpoint: 'http://192.168.1.10:8899/insights/v1/',
      token: 'ingest-secret',
      enabled: true,
      aggregateSignals: true,
    })
    const settings = await readInsightsSettings(directory)
    expect(settings.endpoint).toBe('http://192.168.1.10:8899/insights/v1')
    expect(readInsightsSettingsSync(directory)).toEqual(settings)
    expect(insightsEnvironment(settings)).toEqual({
      IAX_INSIGHTS_ENDPOINT: 'http://192.168.1.10:8899/insights/v1',
      IAX_INSIGHTS_ENABLED: 'true',
      IAX_INSIGHTS_INGEST_TOKEN: 'ingest-secret',
      IAX_INSIGHTS_AGGREGATE: 'true',
    })
  })

  it('validates the endpoint and token before sharing is enabled', () => {
    expect(validateInsightsSettings({ enabled: true, endpoint: '', token: '' }))
      .toEqual({ ok: false, field: 'endpoint' })
    expect(validateInsightsSettings({ enabled: true, endpoint: 'ftp://host/insights', token: 'x' }))
      .toEqual({ ok: false, field: 'endpoint' })
    expect(validateInsightsSettings({ enabled: true, endpoint: 'http://host/insights/v1', token: '' }))
      .toEqual({ ok: false, field: 'token' })
    expect(validateInsightsSettings({ enabled: true, endpoint: 'http://host/insights/v1', token: 'x' }))
      .toMatchObject({ ok: true, settings: { enabled: true, token: 'x' } })
  })
})
