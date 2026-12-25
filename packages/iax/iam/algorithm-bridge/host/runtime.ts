/**
 * The execution half of the IAM algorithm bridge: generated programs and
 * workflows, registered by `@deepseek-ai/iam-algorithm-runtime` so a profile can
 * mount discovery without mounting code execution.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  programRunTool,
  workflowFreezeTool,
  workflowListTool,
  workflowRunTool,
  type BridgePluginConfig,
  type RawToolDefinition,
} from './tools.js'
import { installWorkspaceProbe } from './workspace.js'

/**
 * Register `iam_program_run`, `iam_workflow_list`, `iam_workflow_run` and
 * `iam_workflow_freeze`.
 * @param ctx - the plugin scope whose tools registry receives the definitions.
 * @param config - the deployment's Python, runner and workspace configuration.
 */
export function applyRuntime(ctx: Context, config: BridgePluginConfig = {}): void {
  const currentWorkspace = installWorkspaceProbe(ctx)
  const corpusFirst = (): boolean => typeof ctx.get === 'function' && ctx.get('modelDataPolicy') !== undefined
  const protectedModel = (): boolean => typeof ctx.get === 'function' && ctx.get('iaxModelProtection') !== undefined
  const definitions: RawToolDefinition[] = [
    workflowListTool(config, currentWorkspace),
    workflowRunTool(config, currentWorkspace, corpusFirst, protectedModel),
    workflowFreezeTool(config, currentWorkspace),
    ...(config.legacyTools === false ? [] : [programRunTool(config, currentWorkspace, corpusFirst, protectedModel)]),
  ]
  for (const definition of definitions) {
    ctx.tools.register(definition)
  }
}
