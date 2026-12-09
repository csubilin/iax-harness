import type { Context } from '@deepseek-ai/cordis'
import {
  algorithmDescribeTool,
  algorithmRunTool,
  algorithmSearchTool,
  mineDescribeTool,
  type BridgePluginConfig,
  type RawToolDefinition,
} from './tools.js'
import { installWorkspaceProbe } from './workspace.js'

/**
 * The id this plugin is known by.
 *
 * It must equal this package's patch-row `id` and be distinct from every other
 * bundle's: a duplicate makes the composed tree describe one plugin twice, which
 * is a defect the two view packages shipped with for a while.
 */
export const name = 'iam-algorithm-bridge'

/**
 * The hard gate: without a tools registry there is nothing to register into.
 *
 * Nothing else is injected. This plugin needs no browser, no session store and
 * no job registry; the execution tools that do need a program runner live in
 * `@deepseek-ai/iam-algorithm-runtime`, so a profile can mount discovery
 * without mounting code execution.
 */
export const inject = ['tools']

/**
 * No `Config` schema, and that is a limitation being lived with rather than a
 * choice: a Schemastery schema would mean importing `@deepseek-ai/schemastery`,
 * and this half cannot import any `@deepseek-ai/*` value at runtime.  Cordis
 * passes the row's `config:` through unvalidated when no schema is declared, so
 * the fields below are read with fallbacks and a wrong type is a TypeScript
 * error at the call site instead of a load-time rejection.
 */
export function apply(ctx: Context, config: BridgePluginConfig = {}): void {
  const currentWorkspace = installWorkspaceProbe(ctx)
  const definitions: RawToolDefinition[] = [
    algorithmSearchTool(config, currentWorkspace),
    algorithmDescribeTool(config, currentWorkspace),
    algorithmRunTool(config, currentWorkspace),
    mineDescribeTool(config, currentWorkspace),
  ]
  for (const definition of definitions) {
    ctx.tools.register(definition)
  }
}
