/**
 * The Architecture algorithm bridge: a Python child imports the
 * `iaa_algorithms` nanobind package, and the tools expose its catalog, invoke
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
import { architectureOperationSchemas } from '@deepseek-ai/iaa-architecture'

/** Loader row ID used by the Architecture algorithm bridge. */
export const name = 'iaa-algorithm-bridge'
/** The host tool registry owns the catalog registration. */
export const inject = ['tools']

/** Row configuration; the domain is fixed by the package. */
export type BridgeConfig = Omit<PythonBridgeConfig, 'domain' | 'reviveRevision'>

/**
 * Register `iaa_algorithm_search`, `iaa_algorithm_describe`,
 * `iaa_algorithm_run` and `iaa_algorithm_handle`.
 *
 * Search and describe read the catalog the Python package compiles from the
 * Architecture algorithm registry; run invokes an id, so provider selection and
 * fallback stay in the package. The fixed operation schemas are joined by
 * `operation` for describe and pre-run argument validation. The handle tool
 * opens one native `ArchitectureProject` snapshot that later runs reuse.
 * @param ctx - Tool registry scope for this plugin.
 * @param config - Python package and interpreter configuration.
 */
export function apply(ctx: Context, config: BridgeConfig = {}): void {
  const bridge: PythonBridgeConfig = { domain: 'iaa', ...config }
  const session = createAlgorithmSession(bridge)
  ctx.effect?.(() => () => session.dispose())
  const schemas = architectureOperationSchemas()
  const schemaOf = (entry: CatalogEntry) => (
    typeof entry.operation === 'string' ? schemas.get(entry.operation) : undefined
  )

  for (const tool of catalogTools({
    prefix: 'iaa',
    list: exec => readPythonCatalog(session, exec.signal),
    schemas: schemaOf,
    run: (id, args, exec) => runCatalogAlgorithm(
      session, id, args, exec.signal, schemaOf, 'iaa_algorithm_search',
    ),
    handle: (action, payload, exec) => session.handle(action, payload, exec.signal),
  })) {
    ctx.tools.register(tool)
  }
}
