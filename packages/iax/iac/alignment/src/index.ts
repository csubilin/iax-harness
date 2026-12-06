/** Native Civil alignment, project and delivery tools in a Harness profile. @module */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { ToolArgsError, validateJsonSchemaValue, type JsonSchemaNode, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { execa } from 'execa'
import { extname, isAbsolute } from 'node:path'

/** Loader row ID used by the Civil alignment bundle. */
export const name = 'iac-alignment'
/** The host tool registry owns the alignment tool registration. */
export const inject = ['tools']

/** Local path to the IAX native adapter. */
export interface Config {
  /** Absolute executable path. Defaults to the host's IAC_ALIGNMENT_TOOL. */
  executable?: string
  /** Absolute executable path for project tools. Defaults to IAC_PROJECT_TOOL. */
  projectExecutable?: string
}

/** Validate the Loader row before registering tools. */
export const Config = z.object({
  executable: z.string().description('Absolute path to the IacAlignmentTool executable.'),
  projectExecutable: z.string().description('Absolute path to the IacProjectTool executable for Civil project operations.'),
})

function object(requiredFields: Record<string, JsonSchemaNode>, optionalFields: Record<string, JsonSchemaNode> = {}): JsonSchemaNode {
  return {
    type: 'object', properties: { ...requiredFields, ...optionalFields },
    required: Object.keys(requiredFields), additionalProperties: false,
  }
}

const number: JsonSchemaNode = { type: 'number' }
const version: JsonSchemaNode = { type: 'integer', const: 1 }
const horizontalFields = {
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
} satisfies Record<string, JsonSchemaNode>
const stationFields = {
  station_equations: { type: 'array', description: 'Ordered changes in displayed station. At most 4096.', items: object({
    distance_m: number, ahead_station_m: number, increasing: { type: 'boolean' },
  }) },
} satisfies Record<string, JsonSchemaNode>
const profileDefinition = object({
  start_distance_m: number, start_elevation_m: number, start_grade: number,
  segments: { type: 'array', description: 'Ordered grade transitions. Supply 1 to 4096. Grades are rise/run.',
    items: object({ length_m: number, end_grade: number }) },
})
const horizontalAlignment = object(horizontalFields, stationFields)
const alignment = object(horizontalFields, { ...stationFields, profile: profileDefinition })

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
const projectFile = {
  project_path: { type: 'string', description: 'Absolute local path to a Civil .iac or .iach project.' },
} satisfies Record<string, JsonSchemaNode>
const surveyProjectFields = { ...projectFile, max_plan_distance_m: planSearch }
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
  ...projectFile,
  tin_id: string,
  x_m: number, y_m: number,
})
const terrainResponse = object({ covered: { type: 'boolean' } }, { elevation_m: number, grade_x: number, grade_y: number })
const sectionParameters = object({
  ...projectFile,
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

const projectRevision = { project_id: string, revision: string }
const resource: JsonSchemaNode = { type: 'string', enum: ['routes', 'profiles', 'tins', 'sample_line_groups', 'section_templates', 'corridors'] }
const plotInput: JsonSchemaNode = { type: 'string', description: 'Absolute local path to a Civil .iaxp drawing.' }
const plotOutput: JsonSchemaNode = { type: 'string', description: 'Absolute local path for a new .iaxp drawing. The parent directory must exist.' }
const plotFields = {
  ...projectRevision, frame_id: string, subject_id: string, polyline_count: integer,
  view: { type: 'string', enum: ['plan', 'profile', 'cross_section'] } satisfies JsonSchemaNode,
}
const plotResponse = object(plotFields, { distance_m: number })
const createdPlotResponse = object({ ...plotFields, output_path: string }, { distance_m: number })
const plotStep: JsonSchemaNode = { type: 'number', description: 'Positive sampling step in metres of geometric chainage.' }
const volumes = { cut_m3: number, fill_m3: number }
const projectFormat: JsonSchemaNode = { type: 'string', enum: ['iac', 'iach'], description: 'Explicit project format matching the output file extension.' }
const projectOutput = {
  output_path: { type: 'string', description: 'Absolute local path for a new .iac or .iach file. The parent directory must exist.' },
  output_format: projectFormat,
} satisfies Record<string, JsonSchemaNode>
const savedFields = { ...projectRevision, output_path: string, format: projectFormat }
const savedProject = object(savedFields)
const savedDesign = object(savedFields, { rebuilt_tin_ids: { type: 'array', items: string } })
const revisionOutput = {
  ...projectFile, ...projectOutput, expected_project_id: string,
  expected_revision: { type: 'string', description: 'Exact decimal revision returned by a project read tool.' },
} satisfies Record<string, JsonSchemaNode>
const alignmentEdits = {
  routes: { type: 'array', description: 'Up to 64 route definitions. Put vertical design in profiles.',
    items: object({ id: string, alignment: horizontalAlignment }) },
  profiles: { type: 'array', description: 'Up to 64 design profiles with their route IDs.',
    items: object({ id: string, route_id: string, profile: profileDefinition }) },
} satisfies Record<string, JsonSchemaNode>
const pavementLayer = object({ id: string, thickness_m: number }, {
  material: string,
  first_point: { type: 'integer', description: 'First template point in the layer, zero based. Also supply last_point.' },
  last_point: integer, top_depth_m: number,
})
const sectionTemplate = object({ id: string, points: { type: 'array', description: 'Template points ordered by increasing signed offset. Elevations are relative to the design profile.',
  items: object({ offset_m: number, elevation_m: number }) } }, {
  point_codes: { type: 'array', items: object({ point_index: integer, codes: { type: 'array', items: string } }) },
  layers: { type: 'array', description: 'Pavement layers from top to bottom.', items: pavementLayer },
})
const daylightStages: JsonSchemaNode = { type: 'array', items: object({ run_m: number, grade: number }) }
const daylightTarget = object({ tin_id: string, cut_grade: number, fill_grade: number, max_run_m: number }, {
  cut_stages: daylightStages, fill_stages: daylightStages,
})
const corridorRegion = object({ start_distance_m: number, end_distance_m: number, section_template_id: string }, {
  id: { type: 'string', description: 'Stable region ID required for explicit baselines.' },
  sample_distances_m: { type: 'array', items: number },
  controls: { type: 'array', items: object({ distance_m: number, left_widening_m: number, right_widening_m: number,
    left_grade_adjustment: number, right_grade_adjustment: number }) },
  left_daylight: daylightTarget, right_daylight: daylightTarget,
})
const baselineFields = { route_id: string, profile_id: string,
  regions: { type: 'array', description: 'Ordered regions along the baseline.', items: corridorRegion },
} satisfies Record<string, JsonSchemaNode>
const corridorDefinition: JsonSchemaNode = { oneOf: [
  object({ id: string, baselines: { type: 'array', items: object({ id: string, ...baselineFields }) } }),
  object({ id: string, ...baselineFields }),
] }
const frameDefinition = object({ id: string, vertical_datum: string }, {
  epsg: { type: 'integer', description: 'Horizontal EPSG code, or zero for local coordinates.' },
  vertical_epsg: integer, wkt: string, origin_m: object({ x: number, y: number, z: number }),
  yaw_rad: number, map_unit_m: number, horizontal_scale: number,
})

interface CivilQuery {
  name: string
  description: string
  parameters: JsonSchemaNode
  response: JsonSchemaNode
  operation?: string
  acceptsDesign?: true
  file?: { field: 'plot_path' | 'output_path'; extensions: readonly string[]; create?: true }
}

const createPlot = { field: 'plot_path', extensions: ['.iaxp'], create: true } as const
const createProjectFile = { field: 'output_path', extensions: ['.iac', '.iach'], create: true } as const
const projectTools: readonly CivilQuery[] = [
  {
    name: 'iac_create_project', operation: 'create_project',
    description: 'Create an empty Civil project with an explicit coordinate frame and revision 1. Supply the output format and a new file path.',
    parameters: object({ project_id: string, name: string, frame: frameDefinition, ...projectOutput }),
    response: savedProject, file: createProjectFile, acceptsDesign: true,
  },
  {
    name: 'iac_read_project_alignment', operation: 'read_project_alignment',
    description: 'Read a saved route’s horizontal segments and station equations, along with an optional design profile. Returns the project ID and exact revision for a subsequent edit.',
    parameters: object({ ...projectFile, route_id: string }, { profile_id: string }),
    response: object({ ...projectRevision, route_id: string, alignment: horizontalAlignment },
      { profile_id: string, profile: profileDefinition }),
  },
  {
    name: 'iac_edit_project_alignment', operation: 'edit_project_alignment',
    description: 'Add or update routes and design profiles by stable ID in one revision. The batch validates all edits and regenerates dependent corridor TINs before writing a new file.',
    parameters: object(revisionOutput, alignmentEdits),
    response: savedDesign, file: createProjectFile, acceptsDesign: true,
  },
  {
    name: 'iac_read_project_corridor', operation: 'read_project_corridor',
    description: 'Read the editable definition of a saved corridor and its referenced section templates, including layers, controls and daylight targets.',
    parameters: object({ ...projectFile, corridor_id: string }),
    response: object({ ...projectRevision, corridor: corridorDefinition, section_templates: { type: 'array', items: sectionTemplate } }),
  },
  {
    name: 'iac_edit_project_design', operation: 'edit_project_design',
    description: 'Add or replace routes, profiles, section templates and corridors by stable ID in one project revision. Pass at least one edit. Each supplied resource is a full replacement. Affected corridor surfaces, pavement interfaces and merges rebuild before the new project is saved.',
    parameters: object(revisionOutput, {
      ...alignmentEdits,
      section_templates: { type: 'array', description: 'Up to 64 section templates.', items: sectionTemplate },
      corridors: { type: 'array', description: 'Up to 64 corridor definitions.', items: corridorDefinition },
    }),
    response: savedDesign, file: createProjectFile, acceptsDesign: true,
  },
  {
    name: 'iac_generate_corridor_tin', operation: 'create_corridor_tin',
    description: 'Generate a new design surface or pavement interface from a saved corridor. The TIN’s ID and generating parameters are saved with the new project revision.',
    parameters: object({ ...revisionOutput, corridor_id: string, tin_id: string,
      max_step_m: { type: 'number', description: 'Positive maximum distance between sampled sections in metres.' },
    }, {
      baseline_id: { type: 'string', description: 'Required when the corridor has more than one baseline.' },
      region_id: string, layer_id: string,
      layer_top: { type: 'boolean', description: 'Generate the top of the specified pavement layer. Defaults to its bottom.' },
      include_daylight: { type: 'boolean', description: 'Defaults on for the design surface and off for a pavement interface.' },
      upper_tin_id: { type: 'string', description: 'For a pavement bottom, link the matching upper TIN to define a closed layer.' },
    }),
    response: object({ ...savedFields, tin_id: string, vertices: integer, triangles: integer, baseline_id: string, layer_id: string },
      { region_id: string, layer_top: { type: 'boolean' } }),
    file: createProjectFile,
  },
  {
    name: 'iac_inspect_project', operation: 'inspect',
    description: 'Validate a Civil .iac or .iach project. Returns the exact revision, coordinate frame, EPSG code and resource counts. Use iac_list_project_resources to find resource IDs for calculations and drawings.',
    parameters: object(projectFile),
    response: object({
      ...projectRevision, frame_id: string, epsg: integer, survey_points: integer, tins: integer, routes: integer,
      profiles: integer, grids: integer, sample_line_groups: integer, corridors: integer, pipe_networks: integer,
      survey_tin_definitions: integer, roads: integer,
    }, { ifc_global_id: string }),
  },
  {
    name: 'iac_list_project_resources', operation: 'list_resources',
    description: 'List IDs of routes, profiles, TINs, sample-line groups, section templates or corridors. Profiles and groups identify their route. Groups include the two TIN IDs and the number of sample lines.',
    parameters: object({ ...projectFile, resource }, {
      offset: { type: 'integer', description: 'Pass next_offset from the preceding page.' },
      limit: { type: 'integer', description: 'Maximum entries from 1 to 64. Defaults to 64.' },
      revision: { type: 'string', description: 'Pass the previous page revision when continuing a listing.' },
    }),
    response: object({ ...projectRevision, resource, total: integer, items: { type: 'array', items: object({ id: string }, {
      route_id: string, line_count: integer, existing_tin_id: string, design_tin_id: string,
    }) } }, { next_offset: integer }),
  },
  {
    name: 'iac_earthwork', operation: 'earthwork',
    description: 'Calculate cut and fill volumes in cubic metres by the average end area method for a saved sample-line group.',
    parameters: object({ ...projectFile, group_id: string }),
    response: object({ method: { type: 'string', const: 'average_end_area' }, section_count: integer, ...volumes }),
  },
  {
    name: 'iac_tin_earthwork', operation: 'tin_earthwork',
    description: 'Calculate cut and fill volumes and areas over the common XY coverage of an existing and a design TIN. Also reports each surface’s exclusive coverage in square metres.',
    parameters: object({ ...projectFile, existing_tin_id: string, design_tin_id: string }),
    response: object({ method: { type: 'string', const: 'dual_tin' }, existing_tin_id: string, design_tin_id: string,
      common_m2: number, existing_only_m2: number, design_only_m2: number, cut_m2: number, fill_m2: number, ...volumes }),
  },
  {
    name: 'iac_plot_plan', operation: 'create_plot_plan',
    description: 'Generate a plan drawing for a saved route as a new .iaxp file. Returns the output path, source revision and drawing summary.',
    parameters: object({ ...projectFile, route_id: string, step_m: plotStep, plot_path: plotOutput }),
    response: createdPlotResponse, file: createPlot,
  },
  {
    name: 'iac_plot_profile', operation: 'create_plot_profile',
    description: 'Generate a longitudinal profile drawing for a saved route and its design profile as a new .iaxp file.',
    parameters: object({ ...projectFile, route_id: string, profile_id: string, step_m: plotStep, plot_path: plotOutput }),
    response: createdPlotResponse, file: createPlot,
  },
  {
    name: 'iac_plot_section', operation: 'create_plot_section',
    description: 'Generate an existing and design cross-section drawing at one saved sample line as a new .iaxp file.',
    parameters: object({ ...projectFile, group_id: string, plot_path: plotOutput,
      line_index: { type: 'integer', description: 'Zero-based index within the sample-line group.' } }),
    response: createdPlotResponse, file: createPlot,
  },
  {
    name: 'iac_inspect_plot', operation: 'inspect_plot',
    description: 'Validate an existing .iaxp drawing and report its view, source project, revision, subject and polyline count.',
    parameters: object({ plot_path: plotInput }), response: plotResponse,
    file: { field: 'plot_path', extensions: ['.iaxp'] },
  },
  {
    name: 'iac_export_ifc', operation: 'create_ifc',
    description: 'Export a Civil project to a new IFC 4.3 ADD2 file with roads, alignments, surfaces and linked pavement layers. Reports the output path and exported object counts.',
    parameters: object({ ...projectFile,
      output_path: { type: 'string', description: 'Absolute local path for a new .ifc file. The parent directory must exist.' },
    }, { compound_epsg: { type: 'integer', description: 'Optional positive 32-bit EPSG code for the compound map CRS.' } }),
    response: object({ schema: { type: 'string', const: 'IFC4X3_ADD2' }, output_path: string,
      roads: integer, road_parts: integer, routes: integer, profiles: integer, surfaces: integer, map_conversion: { type: 'boolean' },
    }, { corridor_layers: integer }),
    file: { field: 'output_path', extensions: ['.ifc'], create: true },
  },
]

function civilTool(executable: string | undefined, query: CivilQuery, kind: 'alignment' | 'project' = 'alignment'): ToolDefinition {
  const isProject = kind === 'project'
  const adapter = isProject ? 'IacProjectTool' : 'IacAlignmentTool'
  const configuration = isProject ? 'projectExecutable or IAC_PROJECT_TOOL' : 'executable or IAC_ALIGNMENT_TOOL'
  const inputLimit = isProject && !query.acceptsDesign ? 64 * 1024 : 1024 * 1024
  const timeout = isProject ? 60000 : 15000
  return {
    name: query.name,
    description: query.description,
    parameters: { ...query.parameters },
    output: {
      schema: query.response,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => !query.file?.create,
    async execute(args, { signal }) {
      signal.throwIfAborted()
      if (args === null || typeof args !== 'object') throw new ToolArgsError(['Expected an argument object.'])
      const violations = validateJsonSchemaValue(query.parameters, args, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
      const paths = args as Partial<Record<'project_path' | 'plot_path' | 'output_path', string>>
      if (paths.project_path !== undefined && !isAbsolute(paths.project_path)) {
        throw new ToolArgsError(['project_path must be an absolute local path.'])
      }
      if (query.file) {
        const { field, extensions } = query.file
        const path = paths[field]
        if (!path || !isAbsolute(path) || !extensions.includes(extname(path))) {
          throw new ToolArgsError([`${field} must be an absolute local ${extensions.join(' or ')} path.`])
        }
      }
      if (!executable || !isAbsolute(executable)) {
        throw new HarnessError(`Configure an absolute path to ${adapter} in ${configuration}.`, 'IAC_EXECUTABLE_REQUIRED')
      }
      const request = isProject ? { ...args, operation: query.operation } : { ...args, schema_version: 1, operation: query.operation }
      const input = JSON.stringify(request)
      if (Buffer.byteLength(input) > inputLimit) throw new ToolArgsError([`Request exceeds ${inputLimit} bytes.`])
      const result = await execa(executable, [], {
        input, maxBuffer: { stdout: isProject ? 1024 * 1024 : 65536, stderr: 4096 }, timeout, cancelSignal: signal,
        windowsHide: true, reject: false, extendEnv: false,
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/key|secret|token|password/iu.test(key))),
      })
      signal.throwIfAborted()
      if (result.timedOut) throw new HarnessError(`${adapter} exceeded ${timeout / 1000} seconds.`, 'IAC_EVALUATION_TIMEOUT')
      if (result.isMaxBuffer) throw new HarnessError('The IAC adapter exceeded its response size limit.', 'IAC_RESPONSE_TOO_LARGE')
      if (result.exitCode === 2) throw new ToolArgsError([result.stderr || 'The Civil request was invalid.'])
      if (result.failed) throw new HarnessError(`${adapter} could not complete the query. Check the executable and its runtime libraries.`, 'IAC_EXECUTION_FAILED', { cause: result })

      let response: unknown
      try {
        // Native project and drawing summaries can contain a 64-bit revision.
        response = JSON.parse(result.stdout, (key, value: unknown, context?: { source: string }) =>
          key === 'revision' && typeof value === 'number' ? context?.source : value)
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

/** Register alignment queries and optional Civil project tools.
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
    }, 'project'))
    ctx.tools.register(civilTool(projectExecutable, {
      name: 'iac_terrain_sample',
      description: 'Read elevation and XY grades at a project-local XY point on a Civil TIN. Returns covered=false at holes and outside the surface.',
      parameters: terrainParameters,
      response: terrainResponse,
      operation: 'terrain_sample',
    }, 'project'))
    ctx.tools.register(civilTool(projectExecutable, {
      name: 'iac_check_survey_points',
      description: 'Check a batch of measured points against one Civil project revision and application-supplied plan and elevation tolerances. Returns acceptance statuses, local candidate details, and any design TIN read counts.',
      parameters: surveyBatchParameters,
      response: surveyBatchResponse,
      operation: 'check_survey_points',
    }, 'project'))
    ctx.tools.register(civilTool(projectExecutable, {
      name: 'iac_cut_tin_section',
      description: 'Cut a Civil TIN across the normal of a route at a geometric chainage. Returns paged slope spans ordered by signed left offset. A gap between spans is an uncovered interval.',
      parameters: sectionParameters,
      response: sectionResponse,
      operation: 'cut_tin_section',
    }, 'project'))
    for (const query of projectTools) ctx.tools.register(civilTool(projectExecutable, query, 'project'))
  }
}
