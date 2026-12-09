/**
 * Build search, describe and run tools over a domain's algorithm catalog. A
 * Python child imports the domain's nanobind package; the domain owns the
 * process configuration and schema join, and this package owns the three
 * model-facing envelopes and their argument validation.
 * @module
 */

import {
  ToolArgsError,
  validateJsonSchemaValue,
  type JsonSchemaNode,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import {
  readPythonCatalog,
  runCatalogAlgorithm,
  runPythonAlgorithm,
  type CatalogEntry,
  type CatalogSchemas,
  type PythonBridgeConfig,
  type PythonCatalog,
} from './python.js'

export { readPythonCatalog, runCatalogAlgorithm, runPythonAlgorithm }
export type { CatalogEntry, CatalogSchemas, PythonBridgeConfig, PythonCatalog }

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
}

/** Names the three catalog tools one domain receives. */
export interface CatalogToolNames {
  search: string
  describe: string
  run: string
}

const OPEN_OBJECT: JsonSchemaNode = { type: 'object', additionalProperties: true }

const text = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]

/**
 * The three tool names for one prefix.
 * @param prefix - the domain prefix, such as `iac`.
 * @returns the search, describe and run tool names.
 */
export function catalogToolNames(prefix: string): CatalogToolNames {
  return {
    search: `${prefix}_algorithm_search`,
    describe: `${prefix}_algorithm_describe`,
    run: `${prefix}_algorithm_run`,
  }
}

/** The one-line text a search returns for an entry. */
function brief(entry: CatalogEntry): string {
  const value = entry.summary ?? entry.title ?? entry.operation ?? entry.id
  return String(value)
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
 * The discovery and dispatch tools for one domain.
 *
 * `search` and `describe` read the Python package's catalog on every call, so
 * a provider or build change reaches the next call without a plugin reload.
 * `run` goes through the package's `invoke`, which is where provider selection
 * and fallback stay native.
 * @param domain - the domain's catalog source, schema join and dispatch.
 * @returns the search, describe and run definitions in that order.
 */
export function catalogTools(domain: CatalogDomain): ToolDefinition[] {
  const { search, describe, run } = catalogToolNames(domain.prefix)

  const searchTool: ToolDefinition = {
    name: search,
    description:
      'Search the algorithm catalog and return short entries with their stable ids and a one-line summary. ' +
      'Every whitespace-separated query word must appear in the id, operation, title, summary or route; id matches rank ' +
      'first. An empty query lists the whole catalog. `operation` restricts the list to one fixed operation. ' +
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
        }))
      return { total: entries.length, entries }
    },
  }

  const describeTool: ToolDefinition = {
    name: describe,
    description:
      'The full contract of one catalogued algorithm: the catalog entry (title, inputs, limits, preconditions, route, ' +
      'result schema id) and, when the fixed operation is known, its exact argument and result JSON Schemas. Read it ' +
      'before ' + run + '; the `arguments` schema describes the object ' + run + ' accepts.',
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
      title: `Algorithm: ${String((args as { id?: unknown } | null)?.id ?? '')}`,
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
        throw new ToolArgsError([`Unknown algorithm id ${JSON.stringify(id)}. Call ${search} to list ids.`])
      }
      const schemas = domain.schemas?.(entry)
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
      'and fallback. A missing required input is not a failed call: the answer carries `needs_input: true` and one ' +
      'question per missing input. An unknown id answers with `ok: false` and a refusal naming the search tool. ' +
      'A status-3 refusal from the package is returned as `ok: false` so the model can read it and adjust.',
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
      title: `Run algorithm: ${String((args as { id?: unknown } | null)?.id ?? '')}`,
    }),
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const violations = validateJsonSchemaValue(RUN_PARAMETERS, args, 'arguments')
      if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
      const call = args as { id: string; arguments?: Record<string, unknown> }
      return domain.run(call.id, call.arguments ?? {}, exec)
    },
  }

  return [searchTool, describeTool, runTool]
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
