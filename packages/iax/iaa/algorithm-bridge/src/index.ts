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
  sharedCatalogProvider,
  type CatalogDomain,
  type CatalogEntry,
  type PythonBridgeConfig,
} from '@deepseek-ai/iax-algorithm-catalog'
import { architectureOperationSchemas } from '@deepseek-ai/iaa-architecture'

/** Loader row ID used by the Architecture algorithm bridge. */
export const name = 'iaa-algorithm-bridge'
/** The host tool registry owns the catalog registration. */
export const inject = ['tools']

/** Row configuration; the domain is fixed by the package. */
export type BridgeConfig = Omit<PythonBridgeConfig, 'domain' | 'reviveRevision'> & {
  /** Keep the domain-prefixed catalog tools beside the shared IAX tools. */
  legacyTools?: boolean
}

const sharedMetrics: ReadonlyMap<string, readonly string[]> = new Map([
  ['measure', ['length_m', 'perimeter_m', 'area_m2', 'plan_area_m2', 'surface_area_m2', 'volume_m3',
    'gross_area_m2', 'opening_area_m2', 'net_area_m2', 'gross_volume_m3', 'opening_volume_m3', 'net_volume_m3',
    'face_count', 'flight_count', 'total_rise_m', 'riser_count', 'riser_m', 'run_m', 'path_length_m', 'post_count',
    'base_offset_m', 'sill_height_m', 'top_m', 'wall_length_m', 'profile_area_m2', 'x_lines', 'y_lines', 'node_count',
    'cell_count', 'x_span_m', 'y_span_m', 'radial_span_m', 'angle_span_rad', 'grid.x_lines', 'grid.y_lines',
    'grid.cell_count', 'grid.width_m', 'grid.height_m', 'grid.infill_area_m2', 'grid.infill_volume_m3',
    'grid.opening_area_m2', 'grid.frame_length_m', 'grid.frame_volume_m3']],
])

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

  const domain: CatalogDomain = {
    prefix: 'iaa',
    list: exec => readPythonCatalog(session, exec.signal),
    schemas: schemaOf,
    run: (id, args, exec) => runCatalogAlgorithm(
      session, id, args, exec, schemaOf, 'iaa_algorithm_search',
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
    scope.effect(() => scope.iaxAlgorithms.register('iaa', {
      ...provider,
      async measure(project, measurement, exec) {
        if (measurement.kind !== 'resource-quantities') return { ok: false }
        return provider.run({ id: 'iaa.resource.measure', arguments: {
          project_path: project, kind: measurement.resource_kind, id: measurement.resource_id,
        } }, exec)
      },
    }))
  })
}
