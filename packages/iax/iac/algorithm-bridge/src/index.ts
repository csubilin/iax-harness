/**
 * The Civil algorithm bridge: a Python child imports the merged
 * `iac_algorithms` nanobind package, and the tools expose its catalog, invoke
 * entry and native project handles.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  catalogTools,
  createAlgorithmSession,
  readPythonCatalog,
  runCatalogAlgorithm,
  type CatalogEntry,
  type PythonBridgeConfig,
} from '@deepseek-ai/iax-algorithm-catalog'
import { civilOperationSchemas } from '@deepseek-ai/iac-alignment'

/** Loader row ID used by the Civil algorithm bridge. */
export const name = 'iac-algorithm-bridge'
/** The host tool registry owns the catalog registration. */
export const inject = ['tools']

/** Row configuration; the domain is fixed by the package. */
export type BridgeConfig = Omit<PythonBridgeConfig, 'domain' | 'reviveRevision'>

/**
 * Register `iac_algorithm_search`, `iac_algorithm_describe`,
 * `iac_algorithm_run` and `iac_algorithm_handle`.
 *
 * The `iac_algorithms` package merges the alignment and project operations, so
 * search and describe read one catalog and run invokes an id without adapter
 * routing. The fixed operation schemas are joined by `operation`; Civil
 * responses preserve a 64-bit `revision` as its source string. The handle tool
 * opens one native `CivilProject` snapshot that later runs reuse.
 * @param ctx - Tool registry scope for this plugin.
 * @param config - Python package and interpreter configuration.
 */
export function apply(ctx: Context, config: BridgeConfig = {}): void {
  const bridge: PythonBridgeConfig = { domain: 'iac', reviveRevision: true, ...config }
  const session = createAlgorithmSession(bridge)
  ctx.effect?.(() => () => session.dispose())
  const schemas = civilOperationSchemas()
  const schemaOf = (entry: CatalogEntry) => (
    typeof entry.operation === 'string' ? schemas.get(entry.operation) : undefined
  )

  for (const tool of catalogTools({
    prefix: 'iac',
    list: exec => readPythonCatalog(session, exec.signal),
    schemas: schemaOf,
    run: (id, args, exec) => runCatalogAlgorithm(
      session, id, args, exec.signal, schemaOf, 'iac_algorithm_search',
    ),
    handle: (action, payload, exec) => session.handle(action, payload, exec.signal),
  })) {
    ctx.tools.register(tool)
  }
}
