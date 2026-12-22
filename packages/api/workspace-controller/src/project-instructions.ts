/** Creates the optional starter instructions for a Workspace adopted through the Host controller. */

import { link, lstat, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const instructionFiles = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md']
const starter = '# Project instructions\n\n## Start here\n\n## Run and verify\n\n## Project constraints\n'

/**
 * Publish a complete AGENTS.md only when no conventional instruction file exists at the Workspace root.
 * An existing entry, including a symlink, is left in place.
 * @param directory - canonical directory of a registered local Workspace.
 * @param reportCleanupFailure - reports a staging cleanup failure without changing the publication outcome.
 * @returns after the starter is published or an existing entry makes setup unnecessary.
 */
export async function initializeProjectInstructions(
  directory: string,
  reportCleanupFailure: (error: unknown) => void,
): Promise<void> {
  const existing = await Promise.all(instructionFiles.map(async (name) => {
    try {
      await lstat(join(directory, name))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return false
    }
  }))
  if (existing.some(Boolean)) return

  const destination = join(directory, 'AGENTS.md')
  const stage = await mkdtemp(join(directory, '.dsh-instructions-'))
  try {
    const source = join(stage, 'AGENTS.md')
    await writeFile(source, starter, { flag: 'wx' })
    try {
      await link(source, destination)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  } finally {
    try {
      await rm(stage, { recursive: true, force: true })
    } catch (error) {
      reportCleanupFailure(error)
    }
  }
}
