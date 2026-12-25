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
const resource: JsonSchemaNode = { type: 'string', enum: ['routes', 'profiles', 'tins', 'sample_line_groups', 'section_templates', 'corridors', 'sites', 'catchments', 'pressure_networks', 'control_networks'] }
const plotInput: JsonSchemaNode = { type: 'string', description: 'Absolute local path to a Civil .iaxp drawing.' }
const plotOutput: JsonSchemaNode = { type: 'string', description: 'Absolute local path for a new .iaxp drawing. The parent directory must exist.' }
const plotFields = {
  ...projectRevision, frame_id: string, subject_id: string, polyline_count: integer, text_count: integer,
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
  layer_thickness: { type: 'array', description: 'Variable layer thickness along the region.', items: object({
    layer_id: string, distance_m: number, thickness_m: number }) },
})
const baselineFields = { route_id: string, profile_id: string,
  regions: { type: 'array', description: 'Ordered regions along the baseline.', items: corridorRegion },
} satisfies Record<string, JsonSchemaNode>
const corridorDefinition: JsonSchemaNode = { oneOf: [
  object({ id: string, baselines: { type: 'array', items: object({ id: string, ...baselineFields }) } }),
  object({ id: string, ...baselineFields }),
] }
const saveProjectResponse = object({ project_id: string, revision: string, format: projectFormat })
const inspectFrameResponse = object({
  frame_id: string, epsg: integer, wkt: string, vertical_datum: string, vertical_epsg: integer,
  origin_m: object({ x: number, y: number, z: number }),
  yaw_rad: number, map_unit_m: number, horizontal_scale: number,
})
const roadPartKind: JsonSchemaNode = { type: 'string', enum: [
  'unspecified', 'road_segment', 'intersection', 'carriageway', 'traffic_lane', 'shoulder', 'sidewalk'] }
const inspectRoadResponse = object({
  road_id: string, name: string,
  parts: { type: 'array', items: object({
    id: string, name: string, kind: roadPartKind,
    spans: { type: 'array', items: object({ route_id: string, start_distance_m: number, end_distance_m: number }) },
    baselines: { type: 'array', items: object({ corridor_id: string, baseline_id: string }) },
  }, { parent_part_id: string, ifc_global_id: string }) },
}, { ifc_global_id: string })
const inspectedCorridorRegion = object({
  start_distance_m: number, end_distance_m: number, section_template_id: string,
}, {
  id: string,
  sample_distances_m: { type: 'array', items: number },
  controls: { type: 'array', items: object({
    distance_m: number, left_widening_m: number, right_widening_m: number,
    left_grade_adjustment: number, right_grade_adjustment: number }) },
  left_daylight: daylightTarget, right_daylight: daylightTarget,
  layer_thickness: { type: 'array', items: object({ layer_id: string, distance_m: number, thickness_m: number }) },
  pavement_layers: { type: 'array', items: pavementLayer },
})
const inspectCorridorResponse = object({
  corridor_id: string,
  baselines: { type: 'array', items: object({
    route_id: string, profile_id: string,
    regions: { type: 'array', items: inspectedCorridorRegion },
  }, { id: string }) },
})
const setOutPoint = object({ x_m: number, y_m: number, z_m: number, offset_m: number },
  { codes: { type: 'array', items: string } })
const setOutResponse = object({ points: { type: 'array', items: setOutPoint } }, {
  baseline_id: string, region_id: string, section_template_id: string,
})
const daylightPoint = object({ x_m: number, y_m: number, z_m: number, offset_m: number, run_m: number })
const daylightResponse = object({
  status: { type: 'string', enum: ['contact', 'cut', 'fill', 'coverage_gap', 'not_reached'] },
}, { point: daylightPoint, bends: { type: 'array', items: daylightPoint } })
const generatedTinResponse = object({ tin_id: string, vertices: integer, triangles: integer, revision: string })
const surveyTinResponse = object({ tin_id: string, vertices: integer, triangles: integer, revision: string },
  { excluded_points: integer })
const rebuildSurveyTinResponse = object({
  tin_id: string, revision: string, vertices: integer, triangles: integer,
  elevations_refreshed: { type: 'array', items: string },
  retriangulated: { type: 'array', items: string },
})
const mergedTinResponse = object({
  tin_id: string, vertices: integer, triangles: integer, revision: string,
  source_tin_ids: { type: 'array', items: string },
})
const inspectStoreResponse = object({
  project_id: string, revision: string, storage_version: integer, schema_version: integer,
  survey_points: integer, grids: integer,
  tins: { type: 'array', items: object({ id: string, vertices: integer, triangles: integer }) },
})
const tinPageResponse = object({
  tin_id: string, dataset: { type: 'string', enum: ['vertices', 'triangles'] }, offset: integer,
  rows: { type: 'array', items: { type: 'array', items: number } },
})
const optionalProjectFormat = { output_format: projectFormat } satisfies Record<string, JsonSchemaNode>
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
  localOnly?: true
  acceptsDesign?: true
  file?: { field: 'plot_path' | 'output_path'; extensions: readonly string[]; create?: true; writes?: true }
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
    name: 'iac_save_project', operation: 'save_project',
    description: 'Rewrite or convert a saved Civil project. The output format is explicit or taken from the destination suffix; the source is read first and the new file is published atomically. Use it to normalize a project or write a .iach store for large geometry.',
    parameters: object({ ...projectFile, output_path: projectOutput.output_path }, optionalProjectFormat),
    response: saveProjectResponse,
    file: { field: 'output_path', extensions: ['.iac', '.iach'], writes: true },
  },
  {
    name: 'iac_read_project_alignment', operation: 'read_project_alignment',
    description: 'The editable alignment and profile stay local. Use iac_list_project_resources for resource IDs and iac_inspect_project for the project revision.',
    localOnly: true,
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
    description: 'The editable corridor and section templates stay local. Use iac_inspect_corridor for corridor information or iac_earthwork for quantities.',
    localOnly: true,
    parameters: object({ ...projectFile, corridor_id: string }),
    response: object({ ...projectRevision, corridor: corridorDefinition, section_templates: { type: 'array', items: sectionTemplate } }),
  },
  {
    name: 'iac_inspect_corridor', operation: 'inspect_corridor',
    description: 'Read a saved corridor’s baselines and ordered regions, including controls, daylight targets, variable layer thickness and pavement layers.',
    parameters: object({ ...projectFile, corridor_id: string }), response: inspectCorridorResponse,
  },
  {
    name: 'iac_set_out_corridor', operation: 'set_out_corridor',
    description: 'Set out one corridor section at a distance along a baseline. Returns every template point in project coordinates with its signed offset and point codes, plus the region and section template that produced it.',
    parameters: object({ ...projectFile, corridor_id: string, distance_m: number }, { baseline_id: string }),
    response: setOutResponse,
  },
  {
    name: 'iac_corridor_daylight', operation: 'corridor_daylight',
    description: 'Find where a corridor side meets the ground. By default it uses the region’s saved daylight target; supplying a TIN and cut/fill grades evaluates an explicit target instead. Returns the intersection point, any stage bends and whether the side is in cut, fill, contact, a coverage gap or not reached.',
    parameters: { oneOf: [
      object({ ...projectFile, corridor_id: string, distance_m: number,
        side: { type: 'string', enum: ['left', 'right'], description: 'Corridor side to daylight.' } },
      { baseline_id: string }),
      object({ ...projectFile, corridor_id: string, distance_m: number,
        side: { type: 'string', enum: ['left', 'right'], description: 'Corridor side to daylight.' },
        tin_id: string, cut_grade: number, fill_grade: number, max_run_m: number },
      { baseline_id: string }),
    ] },
    response: daylightResponse,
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
    name: 'iac_grid_to_tin', operation: 'grid_to_tin',
    description: 'Triangulate a saved Civil grid into a new TIN, preserving the grid mask as gaps. Writes the project to a new .iac or .iach file and reports the new TIN and revision.',
    parameters: object({ ...projectFile, grid_id: string, tin_id: string,
      output_path: projectOutput.output_path }, optionalProjectFormat),
    response: generatedTinResponse,
    file: { field: 'output_path', extensions: ['.iac', '.iach'], writes: true },
  },
  {
    name: 'iac_survey_to_tin', operation: 'survey_to_tin',
    description: 'Triangulate a saved survey TIN definition into a new TIN, honoring breaklines and boundary rings. Reports excluded points outside the effective surface. Writes the project to a new file.',
    parameters: object({ ...projectFile, definition_id: string, tin_id: string,
      output_path: projectOutput.output_path }, optionalProjectFormat),
    response: surveyTinResponse,
    file: { field: 'output_path', extensions: ['.iac', '.iach'], writes: true },
  },
  {
    name: 'iac_rebuild_survey_tin', operation: 'rebuild_survey_tin',
    description: 'Update a saved survey TIN from a newer survey project. Points are merged by ID; the TIN keeps its ID and is retriangulated only when plan geometry or the definition changed. Reports which TIN IDs were refreshed or retriangulated.',
    parameters: object({
      ...projectFile,
      survey_path: { type: 'string',
        description: 'Absolute local path to the .iac or .iach carrying the updated points and definition.' },
      tin_id: string,
      output_path: projectOutput.output_path,
    }, optionalProjectFormat),
    response: rebuildSurveyTinResponse,
    file: { field: 'output_path', extensions: ['.iac', '.iach'], writes: true },
  },
  {
    name: 'iac_merge_corridor_tins', operation: 'merge_corridor_tins',
    description: 'Merge corridor surfaces into one field TIN. Later source TINs take precedence in overlap; seam vertices are adjusted within the requested limit. Writes the merged project and reports the ordered source TIN IDs.',
    parameters: object({ ...projectFile, corridor_id: string, tin_id: string,
      source_tin_ids: { type: 'array', items: string,
        description: 'Ordered source TIN IDs; supply at least two. A later TIN wins where they overlap.' },
      max_seam_adjustment_m: { type: 'number', description: 'Largest allowed seam elevation adjustment in metres.' },
      output_path: projectOutput.output_path }, optionalProjectFormat),
    response: mergedTinResponse,
    file: { field: 'output_path', extensions: ['.iac', '.iach'], writes: true },
  },
  {
    name: 'iac_inspect_project', operation: 'inspect',
    description: 'Validate a Civil .iac or .iach project. Returns the exact revision, coordinate frame, EPSG code and resource counts. Use iac_list_project_resources to find resource IDs for calculations and drawings.',
    parameters: object(projectFile),
    response: object({
      ...projectRevision, frame_id: string, epsg: integer, survey_points: integer, tins: integer, routes: integer,
      profiles: integer, grids: integer, sample_line_groups: integer, corridors: integer, pipe_networks: integer,
      survey_tin_definitions: integer, roads: integer, sites: integer, catchments: integer, pressure_networks: integer,
      control_networks: integer,
    }, { ifc_global_id: string }),
  },
  {
    name: 'iac_inspect_frame', operation: 'inspect_frame',
    description: 'Read the saved coordinate frame: EPSG codes, WKT, vertical datum, origin, yaw, map unit and horizontal scale. An empty WKT means the project uses local coordinates.',
    parameters: object(projectFile), response: inspectFrameResponse,
  },
  {
    name: 'iac_inspect_road', operation: 'inspect_road',
    description: 'Read one saved road facility: its parts, part kinds and parent hierarchy, route spans in cumulative route distance, linked corridors and any preserved IFC GlobalIds.',
    parameters: object({ ...projectFile, road_id: string }), response: inspectRoadResponse,
  },
  {
    name: 'iac_inspect_store', operation: 'inspect_store',
    description: 'Read the manifest of a .iach HDF5 project, including storage and schema versions, survey point and grid counts, and the vertex and triangle counts of each TIN.',
    parameters: object(projectFile), response: inspectStoreResponse,
  },
  {
    name: 'iac_read_tin_page', operation: 'read_tin_page',
    description: 'TIN vertices and triangles stay local. Use iac_inspect_store for counts, iac_terrain_sample for point queries, or iac_tin_earthwork for volume.',
    localOnly: true,
    parameters: object({ ...projectFile, tin_id: string,
      dataset: { type: 'string', enum: ['vertices', 'triangles'], description: 'Which TIN dataset to page.' },
      offset: { type: 'integer', description: 'Zero-based row to start at.' },
      count: { type: 'integer', description: 'Rows to read, at most 4096.' } }),
    response: tinPageResponse,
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
    name: 'iac_mass_haul', operation: 'mass_haul',
    description: 'Build a mass-haul analysis for a saved sample-line group: interval cut and fill volumes, cumulative net volume, zero-balance stations, borrow and waste totals, haul moment and average haul.',
    parameters: object({ ...projectFile, group_id: string }),
    response: object({ group_id: string, total_cut_m3: number, total_fill_m3: number,
      borrow_m3: number, waste_m3: number, moment_m4: number, average_haul_m: number,
      balance_distances_m: { type: 'array', items: number },
      intervals: { type: 'array', items: object({ start_distance_m: number, end_distance_m: number,
        cut_m3: number, fill_m3: number, net_m3: number, cumulative_net_m3: number }) } }),
  },
  {
    name: 'iac_pipe_measure', operation: 'pipe_measure',
    description: 'Measure one gravity pipe in a saved Civil pipe network: horizontal length, three-dimensional length and invert falling grade. Use iac_pipe_hydraulics for capacity and normal depth.',
    parameters: object({ ...projectFile, network_id: string, pipe_id: string }),
    response: object({ horizontal_m: number, length_m: number, falling_grade: number }),
  },
  {
    name: 'iac_pipe_hydraulics', operation: 'pipe_hydraulics',
    description: 'Calculate Manning full-flow capacity and, when design_flow_m3_s is supplied, the normal depth, fill ratio and velocity in a circular gravity pipe. A design flow at or above capacity reports surcharged. Roughness defaults to 0.013.',
    parameters: object({ ...projectFile, network_id: string, pipe_id: string },
      { roughness_n: { type: 'number', description: 'Manning roughness coefficient. Defaults to 0.013.' },
        design_flow_m3_s: { type: 'number', description: 'Optional design flow in cubic metres per second.' } }),
    response: object({ network_id: string, pipe_id: string, roughness_n: number,
      horizontal_m: number, fall_m: number, diameter_m: number, slope_m_per_m: number,
      full_flow_area_m2: number, full_flow_capacity_m3_s: number, full_flow_velocity_m_per_s: number,
      design_flow_m3_s: number, normal_depth_m: number, fill_ratio: number,
      design_velocity_m_per_s: number, surcharged: { type: 'boolean' } }),
  },
  {
    name: 'iac_site_topology', operation: 'site_topology',
    description: 'Measure a saved Civil site: total site and parcel areas, uncovered gap, coverage ratio, each parcel area, perimeter and centroid, and shared boundary lengths between adjacent parcels.',
    parameters: object({ ...projectFile, site_id: string }),
    response: object({ site_id: string, site_area_m2: number, parcel_area_m2: number, gap_m2: number,
      coverage_ratio: number,
      parcels: { type: 'array', items: object({ parcel_id: string, area_m2: number, perimeter_m: number,
        centroid_x_m: number, centroid_y_m: number }) },
      adjacencies: { type: 'array', items: object({ first_parcel_id: string, second_parcel_id: string,
        shared_length_m: number }) } }),
  },
  {
    name: 'iac_storm_analysis', operation: 'storm_analysis',
    description: 'Apply the rational method to saved catchments, accumulate peak flows through each dendritic pipe network and report Manning capacity, normal depth, fill ratio and surcharge per pipe.',
    parameters: object({ ...projectFile, rainfall_intensity_mm_per_h: { type: 'number', description: 'Design rainfall intensity in millimetres per hour.' } },
      { roughness_n: { type: 'number', description: 'Manning roughness coefficient. Defaults to 0.013.' },
        network_id: { type: 'string', description: 'Restrict the analysis to one pipe network.' } }),
    response: object({ rainfall_intensity_mm_per_h: number, roughness_n: number,
      catchments: { type: 'array', items: object({ catchment_id: string, network_id: string, node_id: string,
        area_m2: number, runoff_coefficient: number, peak_flow_m3_s: number }) },
      nodes: { type: 'array', items: object({ network_id: string, node_id: string, inflow_m3_s: number }) },
      pipes: { type: 'array', items: object({ network_id: string, pipe_id: string, design_flow_m3_s: number,
        full_flow_capacity_m3_s: number, normal_depth_m: number, fill_ratio: number,
        design_velocity_m_per_s: number, surcharged: { type: 'boolean' } }) } }),
  },
  {
    name: 'iac_pressure_analysis', operation: 'pressure_analysis',
    description: 'Solve steady-state pressure flow in a saved Civil pressure network with Hazen-Williams pipes and linear pump curves. Returns node heads and pressures, pipe flows, velocities and head losses, and pump operating points.',
    parameters: object({ ...projectFile, network_id: string }),
    response: object({ network_id: string, iterations: integer,
      continuity_residual_m3_s: number, energy_residual_m: number,
      nodes: { type: 'array', items: object({ node_id: string, head_m: number, pressure_m: number,
        demand_m3_s: number, fixed_head: { type: 'boolean' } }) },
      pipes: { type: 'array', items: object({ pipe_id: string, flow_m3_s: number,
        velocity_m_per_s: number, headloss_m: number }) },
      pumps: { type: 'array', items: object({ pump_id: string, flow_m3_s: number, head_gain_m: number }) } }),
  },
  {
    name: 'iac_control_adjustment', operation: 'control_adjustment',
    description: 'Adjust a saved planar control network by weighted least squares from distance and azimuth observations. Returns adjusted point coordinates, per-observation residuals and RMS by observation kind.',
    parameters: object({ ...projectFile, network_id: string }),
    response: object({ network_id: string, iterations: integer, distance_rms_m: number, azimuth_rms_rad: number,
      points: { type: 'array', items: object({ point_id: string, x_m: number, y_m: number, fixed: { type: 'boolean' } }) },
      residuals: { type: 'array', items: object({ observation_id: string,
        kind: { type: 'string', enum: ['distance', 'azimuth'] }, residual: number }) } }),
  },
  {
    name: 'iac_pipe_clearance', operation: 'pipe_clearance',
    description: 'Find 3D clearances between pipe axes in saved Civil pipe networks. Reports each pair below minimum_clearance_m, including overlaps. Pipes joined at a node are not reported. Omit network_id to compare every network.',
    parameters: object({ ...projectFile, minimum_clearance_m: { type: 'number', description: 'Required nonnegative minimum clearance in metres.' } },
      { network_id: { type: 'string', description: 'Restrict the check to one pipe network.' } }),
    response: object({ minimum_clearance_m: number, clash_count: integer, clashes: { type: 'array', items: object({
      first_network_id: string, first_pipe_id: string, second_network_id: string, second_pipe_id: string,
      centre_distance_m: number, clearance_m: number }) } }),
  },
  {
    name: 'iac_pipe_headloss', operation: 'pipe_headloss',
    description: 'Calculate steady pressure-flow friction loss in one saved circular pipe with the Hazen-Williams equation. Returns velocity, head loss and hydraulic gradient. Minor losses are not included.',
    parameters: object({ ...projectFile, network_id: string, pipe_id: string,
      flow_m3_s: { type: 'number', description: 'Nonnegative pressure flow in cubic metres per second.' } }, {
      hazen_williams_c: { type: 'number', description: 'Hazen-Williams roughness coefficient. Defaults to 130.' } }),
    response: object({ network_id: string, pipe_id: string, length_m: number, diameter_m: number,
      flow_m3_s: number, velocity_m_per_s: number, hazen_williams_c: number,
      headloss_m: number, gradient_m_per_m: number }),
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
  {
    name: 'iac_export_drawing', operation: 'create_export_drawing',
    description: 'Export an existing .iaxp drawing to a new .dxf or .dwg file. Returns the output path, format, polyline and layer counts.',
    parameters: object({ plot_path: plotInput,
      output_path: { type: 'string', description: 'Absolute local path for a new .dxf or .dwg file. The parent directory must exist.' } }),
    response: object({ plot_path: string, output_path: string, format: string, polylines: integer,
      texts: integer, layers: integer }),
    file: { field: 'output_path', extensions: ['.dxf', '.dwg'], create: true },
  },
]

const alignmentQueries: readonly CivilQuery[] = [
  {
    name: 'iac_alignment_evaluate',
    description: 'Evaluate a Civil horizontal alignment at distances from its start. Returns XY, heading, displayed station and optional design elevation and grade. Use metres and radians in one projected or local engineering coordinate system. The offset affects XY and the elevation stays on the centreline.',
    parameters: evaluateParameters,
    response: evaluateResponse,
  },
  {
    name: 'iac_alignment_locate_station',
    description: 'Find distances from the alignment start for a displayed station in metres. Station equations can produce several matches or skip a station. Read all result pages before choosing a distance. At an equation, kind identifies the back label, ahead label or both. Pass a chosen distance_m to iac_alignment_evaluate for XY and profile.',
    parameters: locateParameters,
    response: locateResponse,
    operation: 'locate_station',
  },
  {
    name: 'iac_alignment_project_point',
    description: 'Find local nearest points on a Civil alignment within a horizontal radius. Returns geometric chainage, display station, signed left offset and any equally distant circular intervals. Read all pages when a route loops or has several nearby sections.',
    parameters: projectPointParameters,
    response: projectPointResponse,
    operation: 'project_point',
  },
]

/**
 * Every fixed operation's schemas, keyed by the native `operation` name.
 *
 * The evaluate query omits `operation` on the adapter request, which is how the
 * adapter selects evaluate; the compiled catalog names that operation
 * `evaluate`, so the mapping supplies the missing name rather than changing the
 * request.
 * @returns The schemas and local-only refusals keyed by native operation name.
 */
export function civilOperationSchemas(): ReadonlyMap<string, {
  arguments: JsonSchemaNode
  result: JsonSchemaNode
  localOnly?: string
}> {
  return new Map([...alignmentQueries, ...projectTools].map(query => [
    query.operation ?? 'evaluate',
    { arguments: query.parameters, result: query.response, ...(query.localOnly ? { localOnly: query.description } : {}) },
  ]))
}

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
    isConcurrencySafe: () => !query.file?.create && !query.file?.writes,
    async execute(args, { signal, agent }) {
      signal.throwIfAborted()
      if (agent !== undefined && query.localOnly) {
        throw new HarnessError(query.description, 'IAX_MODEL_DATA_BLOCKED')
      }
      if (args === null || typeof args !== 'object') throw new ToolArgsError(['Expected an argument object.'])
      const violations = validateJsonSchemaValue(query.parameters, args, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
      const paths = args as Partial<Record<'project_path' | 'survey_path' | 'plot_path' | 'output_path', string>>
      if (paths.project_path !== undefined && !isAbsolute(paths.project_path)) {
        throw new ToolArgsError(['project_path must be an absolute local path.'])
      }
      if (paths.survey_path !== undefined && !isAbsolute(paths.survey_path)) {
        throw new ToolArgsError(['survey_path must be an absolute local path.'])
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

/**
 * Every Civil tool the profile can register, created from the same adapter
 * configuration. The algorithm bridge reuses these definitions as its catalog,
 * so search, describe and run never hold a second copy of a schema.
 * @param config - Native adapter configuration supplied by the profile.
 * @returns The alignment queries, then the project and delivery queries when
 *   a project adapter path is configured.
 */
export function civilToolDefinitions(config: Config): ToolDefinition[] {
  const executable = config.executable ?? process.env.IAC_ALIGNMENT_TOOL
  const definitions = alignmentQueries.map(query => civilTool(executable, query))
  const projectExecutable = config.projectExecutable ?? process.env.IAC_PROJECT_TOOL
  if (!projectExecutable) return definitions
  return [
    ...definitions,
    civilTool(projectExecutable, {
      name: 'iac_check_survey_point',
      description: 'Check a saved or explicit survey point against nearby routes in a Civil .iac or .iach project. Returns candidate stations and signed offsets, measured minus profile elevation, and optional measured minus design TIN elevation at the observed XY.',
      parameters: surveyParameters,
      response: surveyResponse,
      operation: 'check_survey_point',
    }, 'project'),
    civilTool(projectExecutable, {
      name: 'iac_terrain_sample',
      description: 'Read elevation and XY grades at a project-local XY point on a Civil TIN. Returns covered=false at holes and outside the surface.',
      parameters: terrainParameters,
      response: terrainResponse,
      operation: 'terrain_sample',
    }, 'project'),
    civilTool(projectExecutable, {
      name: 'iac_check_survey_points',
      description: 'Check a batch of measured points against one Civil project revision and application-supplied plan and elevation tolerances. Returns acceptance statuses, local candidate details, and any design TIN read counts.',
      parameters: surveyBatchParameters,
      response: surveyBatchResponse,
      operation: 'check_survey_points',
    }, 'project'),
    civilTool(projectExecutable, {
      name: 'iac_cut_tin_section',
      description: 'Cut a Civil TIN across the normal of a route at a geometric chainage. Returns paged slope spans ordered by signed left offset. A gap between spans is an uncovered interval.',
      parameters: sectionParameters,
      response: sectionResponse,
      operation: 'cut_tin_section',
    }, 'project'),
    ...projectTools.map(query => civilTool(projectExecutable, query, 'project')),
  ]
}

/** Register alignment queries and optional Civil project tools.
 * @param ctx - Tool registry scope for this plugin.
 * @param config - Native adapter configuration supplied by the profile.
 */
export function apply(ctx: Context, config: Config): void {
  for (const definition of civilToolDefinitions(config)) ctx.tools.register(definition)
}
