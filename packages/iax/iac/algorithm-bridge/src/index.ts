/**
 * The Civil algorithm bridge: a Python child imports the merged
 * `iac_algorithms` nanobind package, and the three tools expose its catalog
 * and invoke entry.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  catalogTools,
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
 * Register `iac_algorithm_search`, `iac_algorithm_describe` and
 * `iac_algorithm_run`.
 *
 * The `iac_algorithms` package merges the alignment and project operations, so
 * search and describe read one catalog and run invokes an id without adapter
 * routing. The fixed operation schemas are joined by `operation`; Civil
 * responses preserve a 64-bit `revision` as its source string.
 * @param ctx - Tool registry scope for this plugin.
 * @param config - Python package and interpreter configuration.
 */
export function apply(ctx: Context, config: BridgeConfig = {}): void {
  const bridge: PythonBridgeConfig = { domain: 'iac', reviveRevision: true, ...config }
  const schemas = civilOperationSchemas()
  const schemaOf = (entry: CatalogEntry) => (
    typeof entry.operation === 'string' ? schemas.get(entry.operation) : undefined
  )

  for (const tool of catalogTools({
    prefix: 'iac',
    list: exec => readPythonCatalog(bridge, exec.signal),
    schemas: schemaOf,
    run: (id, args, exec) => runCatalogAlgorithm(
      bridge, id, args, exec.signal, schemaOf, 'iac_algorithm_search',
    ),
  })) {
    ctx.tools.register(tool)
  }
}
