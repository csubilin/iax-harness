import { afterEach, describe, expect, it, vi } from 'vitest'
import { INSIGHTS_SCHEMA_VERSION, type AlgorithmDemand } from '@deepseek-ai/dsh-insights-protocol'
import { uploadDemand } from '../src/outbox.ts'

/** One explicit demand. */
const demand: AlgorithmDemand = {
  schema_version: INSIGHTS_SCHEMA_VERSION,
  demand_id: 'demand-1',
  created_at: 1,
  anonymous_id: 'user-a',
  domain: 'iam',
  signal: 'explicit-request',
  key_sha256: 'key',
  key_text: 'a requested algorithm',
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('delivery environment', () => {
  it('takes the endpoint, enable flag, and token from the environment', async () => {
    vi.stubEnv('IAX_INSIGHTS_ENDPOINT', 'http://insights.test/insights/v1/')
    vi.stubEnv('IAX_INSIGHTS_ENABLED', 'true')
    vi.stubEnv('IAX_INSIGHTS_INGEST_TOKEN', 'token')
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"ok":true}', { status: 202 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(uploadDemand({}, demand)).resolves.toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const call = fetchMock.mock.calls[0]
    expect(call?.[0]).toBe('http://insights.test/insights/v1/demands')
    expect(call?.[1]).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer token' } })
  })

  it('stays local when the environment names no enabled endpoint', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(uploadDemand({}, demand)).resolves.toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
