/** Local execution of a published workflow through the IAM AlgorithmBridge. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { BridgeUnavailableError, callBridge, type BridgeOptions } from '@deepseek-ai/iam-algorithm-bridge/python'

/** Execution infrastructure could not return a workflow result. */
export class FrozenFunctionUnavailableError extends HarnessError {
  constructor(message: string) {
    super(message, 'IAX_FUNCTION_RUNTIME_UNAVAILABLE')
  }
}

/** Deployment settings forwarded to the workflow runner. */
export type WorkflowRunConfig = Pick<BridgeOptions,
  'python' | 'pythonPath' | 'bridge' | 'programRunner' | 'allowUnsafeExecution' | 'platformRoot'> & {
    timeoutSeconds?: number
  }

interface WorkflowRunRequest {
  directory: string
  name: string
  arguments: Record<string, unknown>
  workspace: string
  config: WorkflowRunConfig
  signal?: AbortSignal
}

/**
 * Execute an isolated workflow with the same runner and cancellation as IAM tools.
 * @param request - published store, workflow name, arguments and execution workspace.
 * @returns the workflow result or workflow refusal reported by the bridge.
 */
export async function callWorkflowRun(request: WorkflowRunRequest): Promise<Record<string, unknown>> {
  const { config, signal } = request
  const seconds = config.timeoutSeconds ?? 1800
  signal?.throwIfAborted()
  const args = [
    '--name', request.name,
    '--directory', request.directory,
    '--published-function',
    '--workspace', request.workspace,
    '--arguments', JSON.stringify(request.arguments),
    '--isolate',
    '--timeout-seconds', String(seconds),
  ]
  try {
    const outcome = await callBridge('workflow-run', args, {
      ...config,
      timeoutMs: (seconds + 15) * 1000,
      ...(signal === undefined ? {} : { signal }),
    })
    signal?.throwIfAborted()
    if (outcome.ok && outcome.value !== undefined) return outcome.value
    if (outcome.timedOut) throw new FrozenFunctionUnavailableError(`The workflow timed out after ${seconds} seconds`)
    if (outcome.oversized) throw new FrozenFunctionUnavailableError('The workflow output exceeded the runtime limit')
    const diagnostic = outcome.value?.error ?? (outcome.stderr || outcome.stdout).trim().slice(-4000)
    throw new FrozenFunctionUnavailableError(`The workflow runtime failed: ${String(diagnostic || outcome.exitCode)}`)
  } catch (error) {
    if (error instanceof BridgeUnavailableError) throw new FrozenFunctionUnavailableError(error.message)
    throw error
  }
}
