/**
 * Build search, describe and run tools over a domain's algorithm catalog. A
 * Python child imports the domain's nanobind package; the domain owns the
 * process configuration and schema join, and this package owns the three
 * model-facing envelopes and their argument validation.
 * @module
 */

import { HarnessError } from '@deepseek-ai/dsh-error'
import {
  ToolArgsError,
  validateJsonSchemaValue,
  type JsonSchemaNode,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import {
  createAlgorithmSession,
  readPythonCatalog,
  runCatalogAlgorithm,
  runPythonAlgorithm,
  type AlgorithmSession,
  type CatalogEntry,
  type CatalogSchemas,
  type PythonBridgeConfig,
  type PythonCatalog,
} from './python.js'
import type { IaxAlgorithmProvider } from './router.js'

export { createAlgorithmSession, readPythonCatalog, runCatalogAlgorithm, runPythonAlgorithm }
export type { AlgorithmSession, CatalogEntry, CatalogSchemas, PythonBridgeConfig, PythonCatalog }
export { apply, Config, inject, name } from './router.js'
export { ANALYSIS_DISCOVER, ANALYSIS_RUN, analysisTools, projectTypeOf, projectTypesOf } from './analysis.js'
export type { IaxAnalysisBaseAlgorithm, IaxAnalysisCapability } from './router.js'
export type { IaxAlgorithmDomain, IaxAlgorithmProvider } from './router.js'
export type { IaxGeometryMeasure } from './geometry.js'

/** One domain's catalog and dispatch behavior. */
export interface CatalogDomain {
  /** Tool-name prefix, such as `iac`; yields `<prefix>_algorithm_search`. */
  prefix: string
  /** The domain package's compiled catalog and build versions. */
  list(exec: ToolRunContext): Promise<PythonCatalog>
  /** Join a catalog entry to the fixed operation's schemas, when known. */
  schemas?(entry: CatalogEntry): CatalogSchemas | undefined
  /** Run one id with its operation arguments; unknown ids are a ToolArgsError. */
  run(id: string, args: Record<string, unknown>, exec: ToolRunContext): Promise<unknown>
  /** Open, close or read a native project handle when the domain has them. */
  handle?(action: 'open' | 'close' | 'document', payload: Record<string, unknown>, exec: ToolRunContext): Promise<unknown>
}

/**
 * Expose native catalog operations that have a scalar result projection.
 * @param domain - The domain catalog and native operation schemas.
 * @param session - The domain's Python process, shared with its compatibility tools.
 * @param metrics - Approved numeric result paths keyed by native operation.
 * @returns Operations for the shared IAX dispatch service.
 */
export function sharedCatalogProvider(
  domain: Pick<CatalogDomain, 'list' | 'schemas'>,
  session: AlgorithmSession,
  metrics: ReadonlyMap<string, readonly string[]>,
): IaxAlgorithmProvider {
  const [search, describe, run] = catalogTools({
    prefix: 'iax',
    async list(exec) {
      const catalog = await domain.list(exec)
      return { ...catalog, entries: catalog.entries.filter(entry => entry.operation !== undefined && metrics.has(entry.operation)) }
    },
    schemas(entry) {
      const native = domain.schemas?.(entry)
      const fields = entry.operation === undefined ? undefined : metrics.get(entry.operation)
      if (fields === undefined) return native
      return {
        ...native,
        result: { type: 'object', description: `The successful corpus can contain these numeric metrics: ${fields.join(', ')}.` },
      }
    },
    run: (id, args, exec) => runCatalogAlgorithm(
      session, id, args, exec, entry => domain.schemas?.(entry), 'iax_algorithm_search', metrics,
    ),
  })
  return {
    search: (args, exec) => search.execute(args, exec),
    describe: (args, exec) => describe.execute(args, exec),
    run: (args, exec) => run.execute(args, exec),
  }
}

/** Names the tools one domain receives. */
export interface CatalogToolNames {
  search: string
  describe: string
  run: string
  handle: string
}

const OPEN_OBJECT: JsonSchemaNode = { type: 'object', additionalProperties: true }

const text = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]

/**
 * The tool names for one prefix.
 * @param prefix - the domain prefix, such as `iac`.
 * @returns the search, describe, run and handle tool names.
 */
export function catalogToolNames(prefix: string): CatalogToolNames {
  return {
    search: `${prefix}_algorithm_search`,
    describe: `${prefix}_algorithm_describe`,
    run: `${prefix}_algorithm_run`,
    handle: `${prefix}_algorithm_handle`,
  }
}

/** The one-line text a search returns for an entry. */
function brief(entry: CatalogEntry): string {
  return entry.summary ?? entry.title ?? entry.operation ?? entry.id
}

function argumentLabel(args: unknown, field: 'id' | 'action'): string {
  if (typeof args !== 'object' || args === null) return ''
  const value = (args as Partial<Record<typeof field, unknown>>)[field]
  return typeof value === 'string' ? value : ''
}

/** Whether every whitespace-separated word appears in the entry's searchable text. */
function matches(entry: CatalogEntry, words: readonly string[]): boolean {
  const haystack = [entry.id, entry.operation, entry.title, entry.summary, entry.route]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase()
  return words.every(word => haystack.includes(word))
}

/**
 * Ids closest to an unknown id by shared prefix.
 *
 * The first segment is shared by the whole domain and says nothing about which
 * entry was meant, so only a prefix reaching into the next segment counts.
 */
function nearestIds(entries: readonly CatalogEntry[], id: string): string[] {
  const wanted = id.toLowerCase()
  const minimum = Math.max(id.indexOf('.') + 2, 1)
  return entries
    .map(entry => ({ id: entry.id, prefix: commonPrefix(wanted, entry.id.toLowerCase()) }))
    .filter(row => row.prefix >= minimum)
    .sort((left, right) => right.prefix - left.prefix || left.id.localeCompare(right.id))
    .slice(0, 8)
    .map(row => row.id)
}

/** Length of the leading text two strings share. */
function commonPrefix(left: string, right: string): number {
  let index = 0
  while (index < left.length && index < right.length && left[index] === right[index]) index++
  return index
}

/**
 * The discovery and dispatch tools for one domain.
 *
 * `search` and `describe` read the package's catalog on every call, so a
 * provider or build change reaches the next call without a plugin reload.
 * `run` follows the entry's direct or invoke route, so provider selection and
 * fallback stay native. `handle` opens, closes or reads a native project
 * handle, which the live process keeps alive between calls.
 * @param domain - the domain's catalog source, schema join and dispatch.
 * @returns the search, describe and run definitions, then handle when the
 * domain supplies one.
 */
export function catalogTools(domain: CatalogDomain): [ToolDefinition, ToolDefinition, ToolDefinition, ...ToolDefinition[]] {
  const { search, describe, run, handle } = catalogToolNames(domain.prefix)
  const handleHint = domain.handle === undefined
    ? ''
    : ' To run a project operation on an open handle, put `$handle` = the id returned by ' + handle +
      ' at the top level of `arguments`; the snapshot supplies the project input, so omit ' +
      '`project_path`/`project` and pass the operation\'s remaining inputs.'
  const reportHint =
    ' When the call fails with an execution failure, a status-2 refusal, a timeout, or an invalid result, ' +
    'do not retry silently: first call ask_user_question once, offering "Upload minimal report (metadata only)", ' +
    '"Upload with this session excerpt", "Save locally only", and "Do not report"; then call algorithm_report ' +
    'with the chosen scope when that tool is available. Missing inputs, invalid arguments, and unknown ids are not failures and must not ' +
    'trigger that question.'


  const searchTool: ToolDefinition = {
    name: search,
    description:
      'Search the algorithm catalog and return short entries with their stable ids and a one-line summary. ' +
      'Every whitespace-separated query word must appear in the id, operation, title, summary or route; id matches rank ' +
      'first. An empty query lists the whole catalog. `operation` restricts the list to one fixed operation. ' +
      'Each entry reports `call_kind` (`direct` is the default) and `python_direct`; ' + run +
      ' calls the generated direct function, or the package invoke route when the catalog says `invoke`. ' +
      'Follow a hit with ' + describe +
      ' for its full contract and argument schema, then ' + run + ' to execute it. The catalog ids are algorithm ' +
      'ids, not the fixed tool names; use the id this tool returns.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords, not a sentence. Every word must appear in the entry. Omit to list every algorithm.',
        },
        operation: {
          type: 'string',
          description: 'Restrict to one fixed operation name, such as takeoff or check_survey_point.',
        },
      },
      additionalProperties: false,
    },
    output: { schema: OPEN_OBJECT, render: (_args, value) => text(value) },
    presentCall: (args) => {
      const query = (args as { query?: string } | null)?.query
      return { card: 'generic', title: query ? `Search algorithms: ${query}` : 'List algorithms' }
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const violations = validateJsonSchemaValue(SEARCH_PARAMETERS, args, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
      const call = args as { query?: string; operation?: string }
      const query = call.query ?? ''
      const words = query.toLowerCase().split(/\s+/u).filter(Boolean)
      const entries = (await domain.list(exec)).entries
        .filter(entry => exec.agent === undefined || domain.schemas?.(entry)?.localOnly === undefined)
        .filter(entry => call.operation === undefined
          || entry.operation?.toLowerCase() === call.operation.toLowerCase())
        .filter(entry => matches(entry, words))
        .map(entry => ({
          entry,
          idHits: words.filter(word => entry.id.toLowerCase().includes(word)).length,
        }))
        .sort((left, right) => right.idHits - left.idHits || left.entry.id.localeCompare(right.entry.id))
        .map(({ entry }) => ({
          id: entry.id,
          ...(entry.operation === undefined ? {} : { operation: entry.operation }),
          brief: brief(entry),
          ...(entry.route === undefined ? {} : { route: entry.route }),
          call_kind: entry.call_kind ?? null,
          python_direct: entry.call_kind === 'direct' ? entry.python_direct ?? null : null,
          execution: run,
        }))
      return { total: entries.length, entries }
    },
  }

  const describeTool: ToolDefinition = {
    name: describe,
    description:
      'The full contract of one catalogued algorithm: the catalog entry (title, inputs, limits, preconditions, route, ' +
      'call_kind, python_direct, result schema id) and, when the fixed operation is known, its exact argument and ' +
      'result JSON Schemas. Read it before ' + run + '; the `arguments` schema describes the object ' + run +
      ' accepts. An unknown id answers `{ok: false, refused}` with the nearest ids; that is the catalog answering, ' +
      'not a failed call.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: `A stable id returned by ${search}.` },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: { schema: OPEN_OBJECT, render: (_args, value) => text(value) },
    presentCall: args => ({
      card: 'generic',
      title: `Algorithm: ${argumentLabel(args, 'id')}`,
    }),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const violations = validateJsonSchemaValue(DESCRIBE_PARAMETERS, args, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
      const id = (args as { id: string }).id
      const catalog = await domain.list(exec)
      const entry = catalog.entries.find(candidate => candidate.id === id)
      if (entry === undefined) {
        const nearest = nearestIds(catalog.entries, id)
        return {
          ok: false,
          algorithm: id,
          refused: `Unknown algorithm id ${JSON.stringify(id)}. Call ${search} to list ids.`
            + (nearest.length > 0 ? ` Nearest: ${nearest.join(', ')}.` : ''),
        }
      }
      const schemas = domain.schemas?.(entry)
      if (exec.agent !== undefined && schemas?.localOnly !== undefined) {
        throw new HarnessError(schemas.localOnly, 'IAX_MODEL_DATA_BLOCKED')
      }
      return {
        ...entry,
        ...(catalog.catalogVersion === undefined ? {} : { catalog_version: catalog.catalogVersion }),
        ...(catalog.algorithmVersion === undefined ? {} : { algorithm_version: catalog.algorithmVersion }),
        ...(catalog.abiVersion === undefined ? {} : { abi_version: catalog.abiVersion }),
        arguments: schemas?.arguments,
        result: schemas?.result,
      }
    },
  }

  const runTool: ToolDefinition = {
    name: run,
    description:
      'Run one catalogued algorithm by id. Pass the operation arguments inside `arguments`, shaped exactly as the ' +
      describe + ' result reports; the Python package validates them and applies its configured provider selection ' +
      'and fallback. The entry\'s `call_kind` selects the route: `direct` (the default) calls the generated ' +
      '`python_direct` function with the arguments as keyword arguments; `invoke` calls the package\'s JSON invoke. ' +
      'A missing required input is not a failed call: the answer carries `needs_input: true` and one ' +
      'question per missing input. An unknown id answers with `ok: false` and a refusal naming the search tool. ' +
      'A status-2 refusal from the package is returned as `ok: false` so the model can read it and adjust.' +
      reportHint +
      handleHint,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: `A stable id returned by ${search}.` },
        arguments: {
          type: 'object',
          additionalProperties: true,
          description: `The algorithm argument object; its schema is the one ${describe} returns.`,
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: { schema: OPEN_OBJECT, render: (_args, value) => text(value) },
    presentCall: args => ({
      card: 'generic',
      title: `Run algorithm: ${argumentLabel(args, 'id')}`,
    }),
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const violations = validateJsonSchemaValue(RUN_PARAMETERS, args, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
      const call = args as { id: string; arguments?: Record<string, unknown> }
      return domain.run(call.id, call.arguments ?? {}, exec)
    },
  }

  if (domain.handle === undefined) {
    return [searchTool, describeTool, runTool]
  }
  const handleAction = domain.handle.bind(domain)
  const handleTool: ToolDefinition = {
    name: handle,
    description:
      'Open or close a native project handle. A handle owns one validated project snapshot and stays ' +
      'alive between calls: open it once, then put its id at the top level of a ' + run + ' `arguments` object ' +
      'as `$handle` to run project operations against it without passing `project_path`. `open` takes a project ' +
      'file `path`; Architecture also accepts a project `document`. `close` takes the `handle` id. ' +
      'The `document` action is reserved for local callers. Only project operations run on a handle.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'close', 'document'] },
        path: { type: 'string', description: 'open: the project file to load.' },
        document: {
          type: 'object',
          additionalProperties: true,
          description: 'open: an Architecture project document (IAA only).',
        },
        handle: { type: 'string', description: 'close/document: the id an open returned.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: OPEN_OBJECT, render: (_args, value) => text(value) },
    presentCall: args => ({
      card: 'generic',
      title: `Project handle: ${argumentLabel(args, 'action')}`,
    }),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const violations = validateJsonSchemaValue(HANDLE_PARAMETERS, args, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
      const call = args as { action?: unknown; path?: unknown; document?: unknown; handle?: unknown }
      const action = call.action
      if (action !== 'open' && action !== 'close' && action !== 'document') {
        throw new ToolArgsError([`Unknown handle action ${JSON.stringify(action)}.`])
      }
      if (action === 'document' && exec.agent !== undefined) {
        throw new HarnessError('The project document stays local. Use the handle with a local analysis algorithm for the needed facts.', 'IAX_MODEL_DATA_BLOCKED')
      }
      const payload: Record<string, unknown> = {}
      if (action === 'open') {
        const hasPath = typeof call.path === 'string' && call.path.length > 0
        const hasDocument = call.document !== undefined
        if (hasPath === hasDocument) {
          throw new ToolArgsError(['open needs exactly one of `path` or `document`.'])
        }
        if (hasPath) payload.path = call.path
        else payload.document = call.document
      } else {
        if (typeof call.handle !== 'string' || call.handle.length === 0) {
          throw new ToolArgsError([`${action} needs a handle id returned by open.`])
        }
        payload.handle = call.handle
      }
      return handleAction(action, payload, exec)
    },
  }
  return [searchTool, describeTool, runTool, handleTool]
}

const SEARCH_PARAMETERS: JsonSchemaNode = {
  type: 'object',
  properties: { query: { type: 'string' }, operation: { type: 'string' } },
  additionalProperties: false,
}

const DESCRIBE_PARAMETERS: JsonSchemaNode = {
  type: 'object',
  properties: { id: { type: 'string' } },
  required: ['id'],
  additionalProperties: false,
}

const RUN_PARAMETERS: JsonSchemaNode = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    arguments: { type: 'object', additionalProperties: true },
  },
  required: ['id'],
  additionalProperties: false,
}

const HANDLE_PARAMETERS: JsonSchemaNode = {
  type: 'object',
  properties: {
    action: { type: 'string' },
    path: { type: 'string' },
    document: { type: 'object', additionalProperties: true },
    handle: { type: 'string' },
  },
  required: ['action'],
  additionalProperties: false,
}
