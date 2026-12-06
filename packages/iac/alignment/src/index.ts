/** Native Civil alignment queries in a Harness profile. @module */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { ToolArgsError, validateJsonSchemaValue, type JsonSchemaNode, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { execa } from 'execa'
import { isAbsolute } from 'node:path'

/** Loader row ID used by the Civil alignment bundle. */
export const name = 'iac-alignment'
/** The host tool registry owns the alignment tool registration. */
export const inject = ['tools']

/** Local path to the IAX native adapter. */
export interface Config {
  /** Absolute executable path. Defaults to the host's IAC_ALIGNMENT_TOOL. */
  executable?: string
  /** Absolute executable path for project queries. Defaults to IAC_PROJECT_TOOL. */
  projectExecutable?: string
}

/** Validate the Loader row before registering tools. */
export const Config = z.object({
  executable: z.string().description('Absolute path to the IacAlignmentTool executable.'),
  projectExecutable: z.string().description('Absolute path to the IacProjectTool executable for Civil project queries.'),
})

function object(requiredFields: Record<string, JsonSchemaNode>, optionalFields: Record<string, JsonSchemaNode> = {}): JsonSchemaNode {
  return {
    type: 'object', properties: { ...requiredFields, ...optionalFields },
    required: Object.keys(requiredFields), additionalProperties: false,
  }
}

const number: JsonSchemaNode = { type: 'number' }
const version: JsonSchemaNode = { type: 'integer', const: 1 }
const alignment = object({
  start_x_m: number,
  start_y_m: number,
  start_heading_rad: { type: 'number', description: 'Measured from +X toward +Y.' },
  start_station_m: number,
  segments: { type: 'array', description: 'Ordered horizontal segments. Supply 1 to 4096.', items: object({
    length_m: number,
    curvature_per_m: { type: 'number', description: 'Starting curvature in inverse metres. Positive turns left.' },
  }, {
    end_curvature_per_m: { type: 'number', description: 'Optional ending curvature in inverse metres. Curvature varies linearly along the segment. Omit for constant curvature.' },
  }) },
}, {
  station_equations: { type: 'array', description: 'Ordered changes in displayed station. At most 4096.', items: object({
    distance_m: number, ahead_station_m: number, increasing: { type: 'boolean' },
  }) },
  profile: object({
    start_distance_m: number, start_elevation_m: number, start_grade: number,
    segments: { type: 'array', description: 'Ordered grade transitions. Supply 1 to 4096. Grades are rise/run.',
      items: object({ length_m: number, end_grade: number }) },
  }),
})

const evaluateParameters = object({
  alignment,
  queries: { type: 'array', description: 'Supply 1 to 64 distances from the alignment start in input order.', items: object({
    distance_m: number,
  }, { left_offset_m: { type: 'number', description: 'Positive left of travel, zero on the alignment.' } }) },
})

const evaluateResponse = object({
  schema_version: version,
  length_m: number,
  samples: { type: 'array', items: object({
    distance_m: number, left_offset_m: number, x_m: number, y_m: number, heading_rad: number,
    station_m: number, segment_index: { type: 'integer' },
  }, {
    back_station_m: number,
    profile: object({ elevation_m: number, grade: number }),
  }) },
})

const locateParameters = object({
  alignment,
  station_m: { type: 'number', description: 'Displayed station in metres after applying station equations.' },
}, {
  after_distance_m: { type: 'number', description: 'Exclusive distance cursor. Pass next_after_distance_m using the same alignment and station.' },
  limit: { type: 'integer', description: 'Maximum matches to return, from 1 to 64. Defaults to 64.' },
})

const locateResponse = object({
  schema_version: version, length_m: number, station_m: number, total_matches: { type: 'integer' },
  matches: { type: 'array', items: object({
    distance_m: number,
    kind: { type: 'string', enum: ['regular', 'back', 'ahead', 'back_and_ahead'] },
  }) },
}, { next_after_distance_m: number })

const integer: JsonSchemaNode = { type: 'integer' }
const string: JsonSchemaNode = { type: 'string' }
const projectionFields: Record<string, JsonSchemaNode> = {
  distance_m: number, station_m: number, left_offset_m: number, plan_distance_m: number,
  tangent_offset_m: number, kind: { type: 'string', enum: ['normal', 'start', 'end'] },
  centreline_x_m: number, centreline_y_m: number, heading_rad: number, segment_index: integer,
}
const intervalFields: Record<string, JsonSchemaNode> = {
  start_distance_m: number, end_distance_m: number, plan_distance_m: number,
}
const pageFields: Record<string, JsonSchemaNode> = {
  limit: { type: 'integer', description: 'Maximum entries per list, from 1 to 64. Defaults to 64.' },
  candidate_offset: { type: 'integer', description: 'Pass next_candidate_offset from the previous page with the same query.' },
  interval_offset: { type: 'integer', description: 'Pass next_interval_offset from the previous page with the same query.' },
}
const pageResponseOptional = { next_candidate_offset: integer, next_interval_offset: integer }
const pageTotals = { total_candidates: integer, total_ambiguous_intervals: integer }
const planSearch: JsonSchemaNode = { type: 'number', description: 'Nonnegative horizontal search radius in metres.' }
const projectPointParameters = object({ alignment, x_m: number, y_m: number, max_plan_distance_m: planSearch }, pageFields)
const projectPointResponse = object({
  schema_version: version, length_m: number, ...pageTotals,
  candidates: { type: 'array', items: object(projectionFields, { back_station_m: number, profile: object({ elevation_m: number, grade: number }) }) },
  ambiguous_intervals: { type: 'array', items: object(intervalFields) },
}, pageResponseOptional)

const surveyObservationFields: Record<string, JsonSchemaNode> = {
  survey_point_id: { type: 'string', description: 'Saved survey point ID. Supply this, a complete local XYZ triple, or a complete map XYZ triple.' },
  x_m: number, y_m: number, z_m: number,
  map_x: { type: 'number', description: 'X in the project map unit. Use with map_y and map_z.' },
  map_y: number, map_z: number,
}
const surveyOptions: Record<string, JsonSchemaNode> = {
  route_id: { type: 'string', description: 'Optional route filter.' },
  profile_id: { type: 'string', description: 'Optional profile filter. Selects its route.' },
  design_tin_id: { type: 'string', description: 'Optional design TIN to compare at the actual survey XY.' },
}
const surveyProjectFields: Record<string, JsonSchemaNode> = {
  project_path: { type: 'string', description: 'Absolute local path to a Civil .iac or .iach project.' },
  max_plan_distance_m: planSearch,
}
const surveyParameters = object(surveyProjectFields, {
  ...surveyObservationFields, ...surveyOptions,
  ...pageFields,
})
const elevationFields = { design_elevation_m: number, measured_minus_design_m: number }
const surveyResultFields: Record<string, JsonSchemaNode> = {
  observation: object({ x_m: number, y_m: number, z_m: number }), ...pageTotals,
  candidates: { type: 'array', items: object({
    ...projectionFields, route_id: string,
    profiles: { type: 'array', items: object({ profile_id: string, ...elevationFields }) },
  }, { back_station_m: number }) },
  ambiguous_intervals: { type: 'array', items: object({ ...intervalFields, route_id: string }) },
}
const surveyResultOptional = {
  ...pageResponseOptional, survey_point_id: string,
  surface: object({ tin_id: string, covered: { type: 'boolean' } }, elevationFields),
}
const surveyResponse = object(surveyResultFields, surveyResultOptional)
const elevationBasis: JsonSchemaNode = { type: 'string', enum: ['profile', 'surface'],
  description: 'Design elevation used for acceptance. Surface checks require design_tin_id.' }
const surveyBatchParameters = object({
  ...surveyProjectFields,
  observations: { type: 'array', description: 'Supply 1 to 256 saved point IDs or complete coordinate triples.',
    items: object({}, surveyObservationFields) },
  elevation_basis: elevationBasis,
  max_plan_error_m: number, max_elevation_error_m: number,
}, {
  ...surveyOptions,
  candidate_limit: { type: 'integer', description: 'Maximum candidate or interval entries per observation. Defaults to 4.' },
})
const surveyStatuses = ['accepted', 'outside_tolerance', 'ambiguous', 'no_route', 'no_design_coverage']
const surveyBatchResponse = object({
  project_id: string, revision: string, elevation_basis: elevationBasis,
  max_plan_error_m: number, max_elevation_error_m: number,
  summary: object({ accepted: integer, outside_tolerance: integer, ambiguous: integer, no_route: integer, no_design_coverage: integer }),
  results: { type: 'array', items: object({
    ...surveyResultFields, index: integer, status: { type: 'string', enum: surveyStatuses },
  }, surveyResultOptional) },
}, {
  terrain_read: object({ indexed: { type: 'boolean' }, examined_triangles: integer, read_vertices: integer }),
})

const terrainParameters = object({
  project_path: { type: 'string', description: 'Absolute local path to a Civil .iac or .iach project.' },
  tin_id: string,
  x_m: number, y_m: number,
})
const terrainResponse = object({ covered: { type: 'boolean' } }, { elevation_m: number, grade_x: number, grade_y: number })
const sectionParameters = object({
  project_path: { type: 'string', description: 'Absolute local path to a Civil .iac or .iach project.' },
  tin_id: string, route_id: string, distance_m: number, left_width_m: number, right_width_m: number,
}, {
  offset: { type: 'integer', description: 'Pass next_offset from the previous page with the same query.' },
  limit: { type: 'integer', description: 'Spans per page, from 1 to 4096. Defaults to 256.' },
})
const sectionPoint = object({ offset_m: number, elevation_m: number })
const sectionResponse = object({
  route_id: string, tin_id: string, distance_m: number, total_spans: integer,
  spans: { type: 'array', items: object({ start: sectionPoint, end: sectionPoint }) },
}, { next_offset: integer })

interface CivilQuery {
  name: string
  description: string
  parameters: JsonSchemaNode
  response: JsonSchemaNode
  operation?: 'locate_station' | 'project_point' | 'check_survey_point' | 'check_survey_points' | 'terrain_sample' | 'cut_tin_section'
}

function civilTool(executable: string | undefined, query: CivilQuery): ToolDefinition {
  const isProject = ['check_survey_point', 'check_survey_points', 'terrain_sample', 'cut_tin_section']
    .some(operation => operation === query.operation)
  const adapter = isProject ? 'IacProjectTool' : 'IacAlignmentTool'
  const configuration = isProject ? 'projectExecutable or IAC_PROJECT_TOOL' : 'executable or IAC_ALIGNMENT_TOOL'
  const inputLimit = isProject ? 64 * 1024 : 1024 * 1024
  const timeout = isProject ? 60000 : 15000
  return {
    name: query.name,
    description: query.description,
    parameters: { ...query.parameters },
    output: {
      schema: query.response,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, { signal }) {
      signal.throwIfAborted()
      if (args === null || typeof args !== 'object') throw new ToolArgsError(['Expected an argument object.'])
      const violations = validateJsonSchemaValue(query.parameters, args, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
      if (isProject && !isAbsolute((args as { project_path: string }).project_path)) {
        throw new ToolArgsError(['project_path must be an absolute local path.'])
      }
      if (!executable || !isAbsolute(executable)) {
        throw new HarnessError(`Configure an absolute path to ${adapter} in ${configuration}.`, 'IAC_EXECUTABLE_REQUIRED')
      }
      const request = isProject ? { ...args, operation: query.operation } : { ...args, schema_version: 1, operation: query.operation }
      const input = JSON.stringify(request)
      if (Buffer.byteLength(input) > inputLimit) throw new ToolArgsError([`Request exceeds ${inputLimit} bytes.`])
      const result = await execa(executable, [], {
        input, maxBuffer: { stdout: isProject ? 1024 * 1024 : 65536, stderr: 4096 }, timeout, cancelSignal: signal,
        windowsHide: true, reject: false,
      })
      signal.throwIfAborted()
      if (result.timedOut) throw new HarnessError(`${adapter} exceeded ${timeout / 1000} seconds.`, 'IAC_EVALUATION_TIMEOUT')
      if (result.isMaxBuffer) throw new HarnessError('The IAC adapter exceeded its response size limit.', 'IAC_RESPONSE_TOO_LARGE')
      if (result.exitCode === 2) throw new ToolArgsError([result.stderr || 'The Civil request was invalid.'])
      if (result.failed) throw new HarnessError(`${adapter} could not complete the query. Check the executable and its runtime libraries.`, 'IAC_EXECUTION_FAILED', { cause: result })

      let response: unknown
      try {
        response = JSON.parse(result.stdout)
      } catch (cause) {
        throw new HarnessError(`${adapter} returned invalid JSON.`, 'IAC_INVALID_RESPONSE', { cause })
      }
      if (validateJsonSchemaValue(query.response, response).length > 0) {
        throw new HarnessError(`${adapter} returned an invalid response.`, 'IAC_INVALID_RESPONSE')
      }
      return response
    },
  }
}

/** Register the alignment queries and, when configured, project survey and terrain queries.
 * @param ctx - Tool registry scope for this plugin.
 * @param config - Native adapter configuration supplied by the profile.
 */
export function apply(ctx: Context, config: Config): void {
  const executable = config.executable ?? process.env.IAC_ALIGNMENT_TOOL
  ctx.tools.register(civilTool(executable, {
    name: 'iac_alignment_evaluate',
    description: 'Evaluate a Civil horizontal alignment at distances from its start. Returns XY, heading, displayed station and optional design elevation and grade. Use metres and radians in one projected or local engineering coordinate system. The offset affects XY and the elevation stays on the centreline.',
    parameters: evaluateParameters,
    response: evaluateResponse,
  }))
  ctx.tools.register(civilTool(executable, {
    name: 'iac_alignment_locate_station',
    description: 'Find distances from the alignment start for a displayed station in metres. Station equations can produce several matches or skip a station. Read all result pages before choosing a distance. At an equation, kind identifies the back label, ahead label or both. Pass a chosen distance_m to iac_alignment_evaluate for XY and profile.',
    parameters: locateParameters,
    response: locateResponse,
    operation: 'locate_station',
  }))
  ctx.tools.register(civilTool(executable, {
    name: 'iac_alignment_project_point',
    description: 'Find local nearest points on a Civil alignment within a horizontal radius. Returns geometric chainage, display station, signed left offset and any equally distant circular intervals. Read all pages when a route loops or has several nearby sections.',
    parameters: projectPointParameters,
    response: projectPointResponse,
    operation: 'project_point',
  }))
  const projectExecutable = config.projectExecutable ?? process.env.IAC_PROJECT_TOOL
  if (projectExecutable) {
    ctx.tools.register(civilTool(projectExecutable, {
      name: 'iac_check_survey_point',
      description: 'Check a saved or explicit survey point against nearby routes in a Civil .iac or .iach project. Returns candidate stations and signed offsets, measured minus profile elevation, and optional measured minus design TIN elevation at the observed XY.',
      parameters: surveyParameters,
      response: surveyResponse,
      operation: 'check_survey_point',
    }))
    ctx.tools.register(civilTool(projectExecutable, {
      name: 'iac_terrain_sample',
      description: 'Read elevation and XY grades at a project-local XY point on a Civil TIN. Returns covered=false at holes and outside the surface.',
      parameters: terrainParameters,
      response: terrainResponse,
      operation: 'terrain_sample',
    }))
    ctx.tools.register(civilTool(projectExecutable, {
      name: 'iac_check_survey_points',
      description: 'Check a batch of measured points against one Civil project revision and application-supplied plan and elevation tolerances. Returns acceptance statuses, local candidate details, and any design TIN read counts.',
      parameters: surveyBatchParameters,
      response: surveyBatchResponse,
      operation: 'check_survey_points',
    }))
    ctx.tools.register(civilTool(projectExecutable, {
      name: 'iac_cut_tin_section',
      description: 'Cut a Civil TIN across the normal of a route at a geometric chainage. Returns paged slope spans ordered by signed left offset. A gap between spans is an uncovered interval.',
      parameters: sectionParameters,
      response: sectionResponse,
      operation: 'cut_tin_section',
    }))
  }
}
