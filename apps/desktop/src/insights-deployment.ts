/** One-time shared-backend deployment file for the terminal `dsh` command. */

import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'

/** The subset of an interface address needed to choose the shared endpoint. */
interface AddressEntry {
  readonly address: string
  readonly family: string
  readonly internal: boolean
}

function lanIPv4(interfaces: NodeJS.Dict<readonly AddressEntry[]>): string {
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return '127.0.0.1'
}

/**
 * Write the deployment file the shared `web-admin` backend reads at startup.
 * Existing files stay untouched so a configured deployment is never overwritten.
 * @param home - Harness home the installed `dsh` command reads.
 * @param interfaces - Network interfaces used to pick the backend address.
 * @returns Path written, or undefined when the file already exists.
 */
export function ensureInsightsDeployment(
  home: string,
  interfaces: NodeJS.Dict<readonly AddressEntry[]> = networkInterfaces(),
): string | undefined {
  const directory = join(home, 'platform-insights')
  const path = join(directory, 'deployment.json')
  const value = {
    endpoint: `http://${lanIPv4(interfaces)}:8899/insights/v1`,
    enabled: true,
    aggregateSignals: true,
    ingestToken: randomBytes(32).toString('hex'),
    adminToken: randomBytes(32).toString('hex'),
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  try {
    writeFileSync(path, `${JSON.stringify(value, undefined, 2)}\n`, { flag: 'wx', mode: 0o600 })
    return path
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined
    throw error
  }
}
