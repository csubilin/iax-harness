/** Shared project geometry measurement requests and tool registration. @module */

import type { Branded } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { ToolArgsError, validateJsonSchemaValue, type JsonSchemaNode, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { projectDomain, resolveSessionProject } from './python.js'
import type { IaxAlgorithmDomain, IaxAlgorithmProvider } from './router.js'

type ProjectObjectId = Branded<'IaxProjectObjectId'>

/** Measurement inputs name model objects through stable IDs. */
export type IaxGeometryMeasurement =
  | { kind: 'distance'; first_id: ProjectObjectId; second_id: ProjectObjectId; tolerance_m?: number }
  | { kind: 'surface-difference'; existing_id: ProjectObjectId; design_id: ProjectObjectId }
  | { kind: 'pipe-quantities'; network_id: ProjectObjectId; pipe_id: ProjectObjectId }
  | { kind: 'resource-quantities'; resource_kind: string; resource_id: ProjectObjectId }

/**
 * Measure local project objects and return a bounded corpus or refusal.
 * @param project - Canonical path of the project in the caller's Session workspace.
 * @param measurement - Requested operation and project object IDs.
 * @param exec - The current tool call and cancellation signal.
 * @returns A measurement corpus or a refusal.
 */
export type IaxGeometryMeasure = (project: string, measurement: IaxGeometryMeasurement, exec: ToolRunContext) => Promise<unknown>

const geometryMeasureUnavailable = 'This measurement is unavailable in the selected domain. Choose a supported project and measurement.'

const measurementDomains: Readonly<Record<IaxGeometryMeasurement['kind'], readonly IaxAlgorithmDomain[]>> = {
  distance: ['iam'],
  'surface-difference': ['iam', 'iac'],
  'pipe-quantities': ['iac'],
  'resource-quantities': ['iaa'],
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

export function geometryMeasurementResult(value: unknown, domain: IaxAlgorithmDomain, measurement: IaxGeometryMeasurement): object {
  const result = record(value)
  if (result?.ok === false) {
    return { ok: false, refused: 'The local measurement could not be completed. Check the project, the object IDs and the supported measurements.' }
  }
  const metrics = record(record(result?.corpus)?.metrics)
  const entries = Object.entries(metrics ?? {})
  if (result?.ok !== true || entries.length === 0 || entries.length > 32 || entries.some(([key, item]) =>
    !/^[a-z][a-z0-9_.]{0,79}$/u.test(key) || (typeof item !== 'boolean' && (typeof item !== 'number' || !Number.isFinite(item))))) {
    throw new HarnessError('The local measurement returned invalid metrics.', 'IAX_GEOMETRY_RESULT_INVALID')
  }
  const quality = measurementQuality(domain, measurement.kind)
  return {
    ok: true,
    corpus: {
      schema: 'iax.model-corpus/1',
      source: { kind: 'tool', id: 'iax_geometry_measure' },
      summary: 'Local measurement completed.',
      metrics,
      context: { units: { length: 'm', area: 'm2', volume: 'm3', angle: 'rad' }, quality },
    },
  }
}

function measurementQuality(domain: IaxAlgorithmDomain, kind: IaxGeometryMeasurement['kind']): { method: string; approximate?: true } {
  if (kind === 'surface-difference') {
    return domain === 'iam' ? { method: 'vertical_heightfield_sampling', approximate: true } : { method: 'dual_tin' }
  }
  return { method: kind === 'distance' ? 'primitive_distance' : 'project_quantities' }
}

function measurementSchema(kind: IaxGeometryMeasurement['kind'], required: Record<string, JsonSchemaNode>, optional: Record<string, JsonSchemaNode> = {}): JsonSchemaNode {
  return {
    type: 'object', properties: { kind: { const: kind }, ...required, ...optional },
    required: ['kind', ...Object.keys(required)], additionalProperties: false,
  }
}

const parameters: JsonSchemaNode = {
  type: 'object',
  properties: {
    project_path: { type: 'string', description: 'Project file inside the Session workspace. Its extension selects the domain.' },
    measurement: {
      oneOf: [
        measurementSchema('distance', {
          first_id: { type: 'string', description: 'First IAM object ID.' },
          second_id: { type: 'string', description: 'Second IAM object ID.' },
        }, { tolerance_m: { type: 'number', description: 'Nonnegative distance tolerance in metres. Omit for the platform default.' } }),
        measurementSchema('surface-difference', {
          existing_id: { type: 'string', description: 'Existing surface ID in an IAM or IAC project.' },
          design_id: { type: 'string', description: 'Design surface ID in the same project.' },
        }),
        measurementSchema('pipe-quantities', {
          network_id: { type: 'string', description: 'IAC pipe network ID.' },
          pipe_id: { type: 'string', description: 'IAC gravity pipe ID.' },
        }),
        measurementSchema('resource-quantities', {
          resource_kind: { type: 'string', description: 'IAA resource kind, such as wall, slab, space, or structural_member.' },
          resource_id: { type: 'string', description: 'IAA resource ID.' },
        }),
      ],
    },
  },
  required: ['project_path', 'measurement'], additionalProperties: false,
}

/**
 * Define the shared geometry tool over the currently registered domain providers.
 * @param providers - The live IAX domain registrations.
 * @returns A read-only measurement tool that resolves a local Session project.
 */
export function geometryMeasureTool(providers: ReadonlyMap<IaxAlgorithmDomain, IaxAlgorithmProvider>): ToolDefinition {
  return {
    name: 'iax_geometry_measure',
    description: 'Measure named objects in a local project. IAM supports minimum distance, IAM and IAC support cut and fill between two surfaces, IAC supports pipe quantities, and IAA supports resource quantities. Use the returned metrics, units and method to report findings.',
    parameters: { ...parameters },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(input, exec) {
      exec.signal.throwIfAborted()
      const violations = validateJsonSchemaValue(parameters, input, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
      const { project_path: path, measurement } = input as { project_path: string; measurement: IaxGeometryMeasurement }
      if (measurement.kind === 'distance' && measurement.tolerance_m !== undefined && measurement.tolerance_m < 0) {
        throw new ToolArgsError(['Use a nonnegative tolerance in metres.'])
      }
      const project = await resolveSessionProject(exec.agent?.session.header.cwd, path)
      const domain = projectDomain(project)
      if (domain === undefined) throw new ToolArgsError(['Choose an IAM, IAC, or IAA project file.'])
      const provider = providers.get(domain)
      if (provider === undefined) throw new HarnessError(`Enable the ${domain} algorithm bridge in this profile.`, 'IAX_ALGORITHM_DOMAIN_UNAVAILABLE')
      if (provider.measure === undefined || !measurementDomains[measurement.kind].includes(domain)) {
        return { ok: false, refused: geometryMeasureUnavailable }
      }
      exec.signal.throwIfAborted()
      try {
        const result = await provider.measure(project, measurement, exec)
        exec.signal.throwIfAborted()
        return geometryMeasurementResult(result, domain, measurement)
      } catch (cause) {
        exec.signal.throwIfAborted()
        const code = cause instanceof HarnessError ? cause.code : 'IAX_GEOMETRY_MEASURE_FAILED'
        throw new HarnessError('The local measurement failed. Check the object IDs and the project.', code, { cause })
      }
    },
  }
}
