import { applyRuntime } from '@deepseek-ai/iam-algorithm-bridge/runtime'

/** The id this plugin is known by; it must equal its patch row and package. */
export const name = 'iam-algorithm-runtime'

/** The hard gate: without a tools registry there is nothing to register into. */
export const inject = ['tools']

/**
 * Register the execution tools: `iam_program_run`, `iam_workflow_list`,
 * `iam_workflow_run` and `iam_workflow_freeze`.
 *
 * The Python half and the launcher stay in `@deepseek-ai/iam-algorithm-bridge`;
 * this package is the opt-in row that exposes them, so a profile can mount the
 * discovery bridge without mounting generated-code execution.
 * @param ctx - the plugin scope whose tools registry receives the definitions.
 * @param config - the deployment's Python, runner and workspace configuration.
 */
export function apply(ctx, config = {}) {
  applyRuntime(ctx, config)
}
