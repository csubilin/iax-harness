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
  sharedCatalogProvider,
  type CatalogDomain,
  type CatalogEntry,
  type PythonBridgeConfig,
} from '@deepseek-ai/iax-algorithm-catalog'
import { civilOperationSchemas } from '@deepseek-ai/iac-alignment'

/** Loader row ID used by the Civil algorithm bridge. */
export const name = 'iac-algorithm-bridge'
/** The host tool registry owns the catalog registration. */
export const inject = ['tools']

/** Row configuration; the domain is fixed by the package. */
export type BridgeConfig = Omit<PythonBridgeConfig, 'domain' | 'reviveRevision'> & {
  /** Keep the domain-prefixed catalog tools beside the shared IAX tools. */
  legacyTools?: boolean
}

const sharedMetrics: ReadonlyMap<string, readonly string[]> = new Map([
  ['earthwork', ['section_count', 'cut_m3', 'fill_m3']],
  ['tin_earthwork', ['common_m2', 'existing_only_m2', 'design_only_m2', 'cut_m2', 'fill_m2', 'cut_m3', 'fill_m3']],
  ['pipe_measure', ['horizontal_m', 'length_m', 'falling_grade']],
])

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

  const domain: CatalogDomain = {
    prefix: 'iac',
    list: exec => readPythonCatalog(session, exec.signal),
    schemas: schemaOf,
    run: (id, args, exec) => runCatalogAlgorithm(
      session, id, args, exec, schemaOf, 'iac_algorithm_search',
    ),
    handle: (action, payload, exec) => session.handle(action, payload, exec.signal),
  }
  if (config.legacyTools !== false) {
    for (const tool of catalogTools(domain)) {
      ctx.effect(() => ctx.tools.register(tool))
    }
  }
  ctx.inject?.(['iaxAlgorithms'], (scope) => {
    const provider = sharedCatalogProvider(domain, session, sharedMetrics)
    scope.effect(() => scope.iaxAlgorithms.register('iac', {
      ...provider,
      async measure(project, measurement, exec) {
        if (measurement.kind === 'surface-difference') {
          return provider.run({ id: 'iac.tin.earthwork', arguments: {
            project_path: project, existing_tin_id: measurement.existing_id, design_tin_id: measurement.design_id,
          } }, exec)
        }
        if (measurement.kind === 'pipe-quantities') {
          return provider.run({ id: 'iac.pipe.measure', arguments: {
            project_path: project, network_id: measurement.network_id, pipe_id: measurement.pipe_id,
          } }, exec)
        }
        return { ok: false }
      },
    }))
  })
}
