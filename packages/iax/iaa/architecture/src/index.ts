/** Native Architecture project tools in a Harness profile. @module */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { ToolArgsError, validateJsonSchemaValue, type JsonSchemaNode, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { execa } from 'execa'
import { extname, isAbsolute } from 'node:path'

/** Loader row ID used by the Architecture bundle. */
export const name = 'iaa-architecture'
/** The host tool registry owns the Architecture tool registration. */
export const inject = ['tools']

/** Local path to the IAX native adapter. */
export interface Config {
  /** Absolute executable path. Defaults to the host's IAA_PROJECT_TOOL. */
  executable?: string
}

/** Validate the Loader row before registering tools. */
export const Config = z.object({
  executable: z.string().description('Absolute path to the IaaProjectTool executable.'),
})

function object(requiredFields: Record<string, JsonSchemaNode>, optionalFields: Record<string, JsonSchemaNode> = {}): JsonSchemaNode {
  return {
    type: 'object', properties: { ...requiredFields, ...optionalFields },
    required: Object.keys(requiredFields), additionalProperties: false,
  }
}

/** A response whose extra fields are defined by the native operation. */
function open(requiredFields: Record<string, JsonSchemaNode>, optionalFields: Record<string, JsonSchemaNode> = {}): JsonSchemaNode {
  return { type: 'object', properties: { ...requiredFields, ...optionalFields }, required: Object.keys(requiredFields) }
}

const number: JsonSchemaNode = { type: 'number' }
const integer: JsonSchemaNode = { type: 'integer' }
const string: JsonSchemaNode = { type: 'string' }
const version: JsonSchemaNode = { type: 'integer', const: 1 }
const boolean: JsonSchemaNode = { type: 'boolean' }
const projectFile = {
  project_path: { type: 'string', description: 'Absolute local path to an Architecture .iaa or .iaah project.' },
} satisfies Record<string, JsonSchemaNode>
const pageFields = {
  offset: { type: 'integer', description: 'Rows to skip. Defaults to 0; pass next_offset from the previous page.' },
  limit: { type: 'integer', description: 'Maximum entries to return, from 1 to 1024. Defaults to 64.' },
} satisfies Record<string, JsonSchemaNode>
const publish: JsonSchemaNode = { type: 'string', enum: ['create', 'replace'],
  description: 'create refuses an existing destination; replace overwrites it. The tool default is create for create_project and replace for update_project.' }
const projectDocument: JsonSchemaNode = {
  type: 'object',
  description: 'Complete Architecture project JSON. Fields match ArchitectureProject.fbs and the IAA README.',
}
const resourceKind: JsonSchemaNode = {
  type: 'string',
  enum: ['level', 'material', 'wall', 'opening', 'slab', 'roof', 'stair', 'railing', 'space', 'zone',
    'column_grid', 'structural_member', 'grid_assembly', 'curtain_wall', 'property_set', 'schedule',
    'classification', 'classified_element'],
  description: 'The resource list to page.',
}
const measureKind: JsonSchemaNode = {
  type: 'string',
  enum: ['wall', 'opening', 'slab', 'roof', 'stair', 'railing', 'space', 'zone', 'column_grid',
    'structural_member', 'grid_assembly', 'curtain_wall'],
  description: 'The resource type to measure.',
}

const describeResponse = open({
  schema_version: version, project_id: string, name: string, revision: integer,
  frame: object({ id: string, vertical_datum: string, epsg: integer, wkt: string,
    origin_m: object({ x: number, y: number, z: number }), yaw_rad: number }),
  levels: { type: 'array', items: object({ id: string, name: string, elevation_m: number }) },
  counts: { type: 'object', description: 'One count per resource array.' },
})
const listResponse = open({
  schema_version: version, kind: string, total_matches: integer, offset: integer,
  items: { type: 'array', items: { type: 'object', description: 'One resource; fields depend on kind.' } },
}, { next_offset: integer })
const measureResponse = open({ schema_version: version, kind: string, id: string })
const openingsResponse = open({
  schema_version: version, total: integer,
  items: { type: 'array', items: object({ id: string, wall_id: string, fits: boolean, reason: string }) },
})
const takeoffResponse = open({
  schema_version: version, level_id: string,
  rows: { type: 'array', items: object({ kind: string, level_id: string, material_id: string,
    count: integer, length_m: number, area_m2: number, volume_m3: number }) },
})
const gridNodesResponse = open({
  schema_version: version, grid_id: string, total: integer, offset: integer,
  items: { type: 'array', items: object({ x_index: integer, y_index: integer, x_m: number, y_m: number }) },
}, { next_offset: integer })
const spacePoint = object({ x: number, y: number })
const spaceRing: JsonSchemaNode = { type: 'array', items: spacePoint }
const spaceBoundary: JsonSchemaNode = {
  type: 'array', items: object({ start: spacePoint, end: spacePoint, bulge: number }),
}
const deriveSpacesResponse = open({
  schema_version: version, mode: string, level_id: string,
  spaces: { type: 'array', items: object({ level_id: string, area_m2: number, points: spaceRing }, {
    holes: { type: 'array', items: spaceRing },
    boundaries: { type: 'array', items: spaceBoundary },
    boundary_status: { type: 'string', enum: ['baseline', 'inner_face', 'baseline_fallback', 'wall_footprint'] },
  }) },
})
const savedProject = open({ schema_version: version, status: string, project_id: string,
  revision: integer, output_path: string })
const propertiesResponse = open({
  schema_version: version, element_kind: string, element_id: string,
  sets: { type: 'array', items: object({ id: string, name: string,
    properties: { type: 'array', items: object({ key: string, value: string }) } }) },
})
const classificationsResponse = open({
  schema_version: version, element_kind: string, element_id: string,
  classifications: { type: 'array', items: object({ classification_id: string, system: string,
    code: string, name: string }) },
})
const scheduleResponse = open({
  schema_version: version, schedule_id: string, name: string, element_kind: string, level_id: string,
  property_keys: { type: 'array', items: string }, total: integer, offset: integer,
  rows: { type: 'array', items: object({ id: string, level_id: string,
    properties: { type: 'object', description: 'One value per property key; missing keys are empty strings.' } }) },
}, { next_offset: integer })
const exportIfcResponse = open({
  schema_version: version, status: string, schema: { type: 'string', const: 'IFC4X3_ADD2' },
  output_path: string, levels: integer, walls: integer, openings: integer, doors: integer,
  windows: integer, slabs: integer, roofs: integer, stairs: integer, stair_flights: integer,
  railings: integer, members: integer, grids: integer, curtain_walls: integer,
  grid_assemblies: integer, spaces: integer, property_sets: integer, classifications: integer,
})
const projectResponse = open({ schema_version: version, operation: string, project_path: string,
  project: { type: 'object', description: 'Complete project document accepted by update_project.' } })

interface ArchitectureQuery {
  name: string
  operation: string
  description: string
  parameters: JsonSchemaNode
  response: JsonSchemaNode
  localOnly?: true
  /** The destination path the harness may create or overwrite. */
  file?: { field: 'output_path'; extensions: readonly string[]; create?: boolean }
}

const adapter = 'IaaProjectTool'
const architectureTools: readonly ArchitectureQuery[] = [
  {
    name: 'iaa_describe', operation: 'describe',
    description: 'Validate an Architecture .iaa or .iaah project and report its revision, coordinate frame, levels and resource counts. Start here to find the resource types and IDs for the other tools.',
    parameters: object(projectFile), response: describeResponse,
  },
  {
    name: 'iaa_list_resources', operation: 'list_resources',
    description: 'Page resources of one kind in an Architecture project. Use level_id to filter by storey; openings accept parent_id as the host wall and structural members as the column grid. The response includes total_matches and next_offset.',
    parameters: object({ ...projectFile, kind: resourceKind }, { level_id: string, parent_id: string, ...pageFields }),
    response: listResponse,
  },
  {
    name: 'iaa_measure', operation: 'measure',
    description: 'Measure one Architecture resource: wall or opening areas and volumes, slab/roof/space areas and volumes, stair risers and run, railing length and posts, member cross-section volume, column-grid nodes and cells, or curtain-wall/assembly infill and frames.',
    parameters: object({ ...projectFile, kind: measureKind, id: string }), response: measureResponse,
  },
  {
    name: 'iaa_check_openings', operation: 'check_openings',
    description: 'Report whether every door, window and opening fits its host wall. Pass project_path for a saved project, or project for candidate data in the create_project format; exactly one. A project that reads successfully has no failing rows, so use this to diagnose candidate data before create_project.',
    parameters: { oneOf: [
      object(projectFile),
      object({ project: projectDocument }),
    ] },
    response: openingsResponse,
  },
  {
    name: 'iaa_takeoff', operation: 'takeoff',
    description: 'Group Architecture quantities by kind, level and material. Walls use net side area and volume after openings; slabs, roofs and spaces report area and volume; stairs, railings and members report length; grid infills and frames are separate rows.',
    parameters: object(projectFile, { level_id: string }), response: takeoffResponse,
  },
  {
    name: 'iaa_grid_nodes', operation: 'grid_nodes',
    description: 'Page the plan nodes of one rectangular or radial column grid. x_index and y_index identify radial angle and radius for radial grids.',
    parameters: object({ ...projectFile, grid_id: string }, pageFields), response: gridNodesResponse,
  },
  {
    name: 'iaa_derive_spaces', operation: 'derive_spaces',
    description: 'Derive closed plan spaces from the walls on one level. mode=centerline uses wall baselines; mode=inner_face offsets each face edge by half its wall width and falls back to the centerline when the offset is invalid.',
    parameters: object(projectFile, { level_id: string,
      mode: { type: 'string', enum: ['centerline', 'inner_face'], description: 'Boundary basis. Defaults to centerline.' } }),
    response: deriveSpacesResponse,
  },
  {
    name: 'iaa_get_project', operation: 'get_project',
    description: 'The complete Architecture project stays local. Use iaa_measure or iaa_takeoff for quantities.',
    localOnly: true,
    parameters: object(projectFile), response: projectResponse,
  },
  {
    name: 'iaa_create_project', operation: 'create_project',
    description: 'Validate and publish a complete Architecture project as .iaa or .iaah. The output extension selects the container; .iaah requires the native HDF5 build. create refuses an existing file unless replace is requested.',
    parameters: object({ output_path: { type: 'string', description: 'Absolute local path for a new .iaa or .iaah file.' },
      project: projectDocument }, { publish }),
    response: savedProject,
    file: { field: 'output_path', extensions: ['.iaa', '.iaah'], create: true },
  },
  {
    name: 'iaa_update_project', operation: 'update_project',
    description: 'Replace an existing Architecture .iaa or .iaah project with a complete validated document. The project_path must already exist; publish defaults to replace.',
    parameters: object({ ...projectFile, project: projectDocument }, { publish }),
    response: savedProject,
  },
  {
    name: 'iaa_get_properties', operation: 'get_properties',
    description: 'Read every property set on one element. element_kind uses the list_resources names; each set returns its ID, name and key/value properties.',
    parameters: object({ ...projectFile, element_kind: string, element_id: string }),
    response: propertiesResponse,
  },
  {
    name: 'iaa_get_classifications', operation: 'get_classifications',
    description: 'Read the classification entries of one element. Each entry returns its dictionary ID, system, code and name.',
    parameters: object({ ...projectFile, element_kind: string, element_id: string }),
    response: classificationsResponse,
  },
  {
    name: 'iaa_schedule', operation: 'schedule',
    description: 'Run a stored element schedule. Each row has an element ID, its level and one value per property key; missing values are empty strings. The schedule may be limited to one level and is paged.',
    parameters: object({ ...projectFile, schedule_id: string }, pageFields), response: scheduleResponse,
  },
  {
    name: 'iaa_export_ifc', operation: 'export_ifc',
    description: 'Export the project as IFC4X3_ADD2 STEP: storeys, walls, openings and doors/windows, slabs, spaces, roofs, stairs and flights, railings, members, grids, curtain walls, materials, property sets and classifications. The destination must be a new .ifc file.',
    parameters: object({ ...projectFile, output_path: { type: 'string', description: 'Absolute local path for a new .ifc file.' } },
      { publish }),
    response: exportIfcResponse,
    file: { field: 'output_path', extensions: ['.ifc'], create: true },
  },
]

/** The fixed operation's argument and result schemas, for the algorithm bridge. */
export interface ArchitectureOperationSchema {
  arguments: JsonSchemaNode
  result: JsonSchemaNode
  /** Refusal with a local analysis alternative for a result reserved for local callers. */
  localOnly?: string
}

/**
 * Every fixed operation's schemas and local-only rules.
 * @returns The operation metadata keyed by native operation name.
 */
export function architectureOperationSchemas(): ReadonlyMap<string, ArchitectureOperationSchema> {
  return new Map(architectureTools.map(query => [
    query.operation,
    { arguments: query.parameters, result: query.response, ...(query.localOnly ? { localOnly: query.description } : {}) },
  ]))
}

function architectureTool(executable: string | undefined, query: ArchitectureQuery): ToolDefinition {
  const configuration = 'executable or IAA_PROJECT_TOOL'
  const inputLimit = 1024 * 1024
  const timeout = 60000
  return {
    name: query.name,
    description: query.description,
    parameters: { ...query.parameters },
    output: {
      schema: query.response,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => !query.file?.create,
    async execute(args, { signal, agent }) {
      signal.throwIfAborted()
      if (agent !== undefined && query.localOnly) {
        throw new HarnessError(query.description, 'IAX_MODEL_DATA_BLOCKED')
      }
      if (args === null || typeof args !== 'object') throw new ToolArgsError(['Expected an argument object.'])
      const violations = validateJsonSchemaValue(query.parameters, args, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
      const paths = args as Partial<Record<'project_path' | 'output_path', string>>
      if (paths.project_path !== undefined) {
        const extension = extname(paths.project_path).toLowerCase()
        if (!isAbsolute(paths.project_path) || (extension !== '.iaa' && extension !== '.iaah')) {
          throw new ToolArgsError(['project_path must be an absolute local .iaa or .iaah path.'])
        }
      }
      if (query.file) {
        const { field, extensions } = query.file
        const path = paths[field]
        if (!path || !isAbsolute(path) || !extensions.includes(extname(path).toLowerCase())) {
          throw new ToolArgsError([`${field} must be an absolute local ${extensions.join(' or ')} path.`])
        }
      }
      if (!executable || !isAbsolute(executable)) {
        throw new HarnessError(`Configure an absolute path to ${adapter} in ${configuration}.`, 'IAA_EXECUTABLE_REQUIRED')
      }
      const request: Record<string, unknown> = { ...(args as Record<string, unknown>), schema_version: 1, operation: query.operation }
      if (query.operation === 'export_ifc' && request.publish === undefined) request.publish = 'create'
      const input = JSON.stringify(request)
      if (Buffer.byteLength(input) > inputLimit) throw new ToolArgsError([`Request exceeds ${inputLimit} bytes.`])
      const result = await execa(executable, [], {
        input, maxBuffer: { stdout: 32 * 1024 * 1024, stderr: 4096 }, timeout, cancelSignal: signal,
        windowsHide: true, reject: false, extendEnv: false,
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/key|secret|token|password/iu.test(key))),
      })
      signal.throwIfAborted()
      if (result.timedOut) throw new HarnessError(`${adapter} exceeded ${timeout / 1000} seconds.`, 'IAA_EVALUATION_TIMEOUT')
      if (result.isMaxBuffer) throw new HarnessError('The IAA adapter exceeded its response size limit.', 'IAA_RESPONSE_TOO_LARGE')
      if (result.exitCode === 2) throw new ToolArgsError([result.stderr || 'The Architecture request was invalid.'])
      if (result.failed) throw new HarnessError(`${adapter} could not complete the query. Check the executable and its runtime libraries.`, 'IAA_EXECUTION_FAILED', { cause: result })

      let response: unknown
      try {
        response = JSON.parse(result.stdout)
      } catch (cause) {
        throw new HarnessError(`${adapter} returned invalid JSON.`, 'IAA_INVALID_RESPONSE', { cause })
      }
      if (validateJsonSchemaValue(query.response, response).length > 0) {
        throw new HarnessError(`${adapter} returned an invalid response.`, 'IAA_INVALID_RESPONSE')
      }
      return response
    },
  }
}

/**
 * Every Architecture tool the profile can register. The algorithm bridge
 * reuses these definitions as its catalog, so search, describe and run never
 * hold a second copy of a schema.
 * @param config - Native adapter configuration supplied by the profile.
 * @returns One definition per Architecture operation.
 */
export function architectureToolDefinitions(config: Config): ToolDefinition[] {
  const executable = config.executable ?? process.env.IAA_PROJECT_TOOL
  return architectureTools.map(query => architectureTool(executable, query))
}

/** Register the Architecture tool surface.
 * @param ctx - Tool registry scope for this plugin.
 * @param config - Native adapter configuration supplied by the profile.
 */
export function apply(ctx: Context, config: Config): void {
  for (const definition of architectureToolDefinitions(config)) ctx.tools.register(definition)
}
