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
}

/** Validate the Loader row before registering tools. */
export const Config = z.object({
  executable: z.string().description('Absolute path to the IacAlignmentTool executable.'),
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

interface AlignmentQuery {
  name: string
  description: string
  parameters: JsonSchemaNode
  response: JsonSchemaNode
  operation?: 'locate_station'
}

function alignmentTool(executable: string | undefined, query: AlignmentQuery): ToolDefinition {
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
      if (!executable || !isAbsolute(executable)) {
        throw new HarnessError('Configure an absolute path to IacAlignmentTool in executable or IAC_ALIGNMENT_TOOL.', 'IAC_EXECUTABLE_REQUIRED')
      }
      const input = JSON.stringify({ ...args, schema_version: 1, operation: query.operation })
      if (Buffer.byteLength(input) > 1024 * 1024) throw new ToolArgsError(['Request exceeds 1 MiB.'])
      const result = await execa(executable, [], {
        input, maxBuffer: { stdout: 65536, stderr: 4096 }, timeout: 15000, cancelSignal: signal,
        windowsHide: true, reject: false,
      })
      signal.throwIfAborted()
      if (result.timedOut) throw new HarnessError('Alignment evaluation exceeded 15 seconds.', 'IAC_EVALUATION_TIMEOUT')
      if (result.isMaxBuffer) throw new HarnessError('The IAC adapter exceeded its response size limit.', 'IAC_RESPONSE_TOO_LARGE')
      if (result.exitCode === 2) throw new ToolArgsError([result.stderr || 'The alignment request was invalid.'])
      if (result.failed) throw new HarnessError('IacAlignmentTool could not complete the query. Check the executable and its runtime libraries.', 'IAC_EXECUTION_FAILED', { cause: result })

      let response: unknown
      try {
        response = JSON.parse(result.stdout)
      } catch (cause) {
        throw new HarnessError('IacAlignmentTool returned invalid JSON.', 'IAC_INVALID_RESPONSE', { cause })
      }
      if (validateJsonSchemaValue(query.response, response).length > 0) {
        throw new HarnessError('IacAlignmentTool returned an invalid version 1 response.', 'IAC_INVALID_RESPONSE')
      }
      return response
    },
  }
}

/** Register the alignment and station queries. Each child is settled before its call returns.
 * @param ctx - Tool registry scope for this plugin.
 * @param config - Native adapter configuration supplied by the profile.
 */
export function apply(ctx: Context, config: Config): void {
  const executable = config.executable ?? process.env.IAC_ALIGNMENT_TOOL
  ctx.tools.register(alignmentTool(executable, {
    name: 'iac_alignment_evaluate',
    description: 'Evaluate a Civil horizontal alignment at distances from its start. Returns XY, heading, displayed station and optional design elevation and grade. Use metres and radians in one projected or local engineering coordinate system. The offset affects XY and the elevation stays on the centreline.',
    parameters: evaluateParameters,
    response: evaluateResponse,
  }))
  ctx.tools.register(alignmentTool(executable, {
    name: 'iac_alignment_locate_station',
    description: 'Find distances from the alignment start for a displayed station in metres. Station equations can produce several matches or skip a station. Read all result pages before choosing a distance. At an equation, kind identifies the back label, ahead label or both. Pass a chosen distance_m to iac_alignment_evaluate for XY and profile.',
    parameters: locateParameters,
    response: locateResponse,
    operation: 'locate_station',
  }))
}
