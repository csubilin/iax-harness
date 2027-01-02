import { rename } from 'node:fs/promises'
import { beforeEach, expect, it, vi } from 'vitest'
import { renameDevtoolsOutput } from '../packages/experimental/inspector/scripts/build-devtools.ts'

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  rename: vi.fn(),
}))

const renameMock = vi.mocked(rename)

beforeEach(() => { renameMock.mockReset() })

it('retries transient rename errors on Windows and preserves errors elsewhere', async () => {
  const error = Object.assign(new Error('temporary filesystem contention'), { code: 'EPERM' })
  renameMock.mockRejectedValueOnce(error).mockResolvedValueOnce()

  if (process.platform === 'win32') {
    await expect(renameDevtoolsOutput('source', 'destination')).resolves.toBeUndefined()
    expect(renameMock).toHaveBeenCalledTimes(2)
    expect(renameMock).toHaveBeenLastCalledWith('source', 'destination')
    return
  }

  await expect(renameDevtoolsOutput('source', 'destination')).rejects.toBe(error)
  expect(renameMock).toHaveBeenCalledTimes(1)
})

it('surfaces a persistent Windows rename error after the retry budget', async () => {
  const error = Object.assign(new Error('persistent filesystem contention'), { code: 'EPERM' })
  renameMock.mockRejectedValue(error)

  if (process.platform !== 'win32') {
    await expect(renameDevtoolsOutput('source', 'destination')).rejects.toBe(error)
    expect(renameMock).toHaveBeenCalledTimes(1)
    return
  }

  await expect(renameDevtoolsOutput('source', 'destination')).rejects.toBe(error)
  expect(renameMock).toHaveBeenCalledTimes(9)
})

it('does not retry unrelated rename errors', async () => {
  const error = Object.assign(new Error('missing source'), { code: 'ENOENT' })
  renameMock.mockRejectedValue(error)

  await expect(renameDevtoolsOutput('source', 'destination')).rejects.toBe(error)
  expect(renameMock).toHaveBeenCalledTimes(1)
})
