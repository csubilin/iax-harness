/**
 * The optional `ctx.workingDirectory` seam shared by the discovery and runtime
 * halves of the IAM bridge.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'

/**
 * The `ctx.workingDirectory` service, as much of it as these tools use.
 *
 * Structural, for the reason everything else in these host halves is: a host
 * half resolves `node:` builtins and its own files and no `@deepseek-ai/*`
 * value, so the type cannot be imported even though the service can.
 */
interface WorkingDirectoryService {
  /** The directory this Session is working in, validated before it is returned. */
  ensure(agent: unknown, signal?: AbortSignal): Promise<string>
}

/** The calling session's directory, or undefined when no service is mounted. */
export type WorkspaceProbe = (exec: { agent?: unknown; signal: AbortSignal }) => Promise<string | undefined>

/**
 * Install the optional workspace seam and return the probe the tools call.
 *
 * A SEAM AND NOT A GATE. Naming `workingDirectory` in the static `inject` would
 * stop the whole plugin loading in a composition that mounts no session
 * directories, which is exactly the headless and acp profiles these tools are
 * most useful in. With no service the probe answers undefined and the
 * configured workspace is used instead.
 *
 * @param ctx - the plugin scope whose `inject` installs the seam.
 * @returns a probe that asks the service, or answers undefined.
 */
export function installWorkspaceProbe(ctx: Context): WorkspaceProbe {
  let directories: WorkingDirectoryService | undefined
  ctx.inject?.(['workingDirectory'], (scope) => {
    directories = (scope as { workingDirectory?: WorkingDirectoryService }).workingDirectory
    return () => {
      directories = undefined
    }
  })

  /**
   * Which directory the calling Session is working in.
   *
   * NOT caught and defaulted: `ensure` fails when the session's directory is
   * gone and its original project cannot be restored, and answering "no
   * workspace" there would write a user's workflows somewhere they did not
   * choose. A failure is a failure, and the tool call says so.
   *
   * A call with no agent -- a scripted or programmatic invocation rather than a
   * session's -- has no directory to ask about, and gets no workspace from here.
   */
  return async (exec) => {
    if (directories === undefined || exec.agent === undefined) return undefined
    return directories.ensure(exec.agent, exec.signal)
  }
}
