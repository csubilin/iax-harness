/** Model-facing dispatch for registered IAX algorithm domains. @module */

import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import {
  ToolArgsError,
  validateJsonSchemaValue,
  type JsonSchemaNode,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { analysisTools, type IaxAnalysisBaseAlgorithm, type IaxAnalysisCapability } from './analysis.js'
import { geometryMeasureTool, type IaxGeometryMeasure } from './geometry.js'
import { programRunTool, type IsolatedProgramRunner } from './program.js'

export type { IaxAnalysisBaseAlgorithm, IaxAnalysisCapability } from './analysis.js'

/** Domain selector for platform algorithm tools. */
export type IaxAlgorithmDomain = 'iam' | 'iac' | 'iaa'

/** Local algorithm operations that can disclose results to the model. */
export interface IaxAlgorithmProvider {
  /** Find operations available to this caller. */
  search: ToolDefinition['execute']
  /** Read the inputs and result contract for one discovered operation. */
  describe: ToolDefinition['execute']
  /** Execute one operation and return its model-visible result. */
  run: ToolDefinition['execute']
  /** Measure project geometry using the shared request vocabulary, when supported. */
  measure?: IaxGeometryMeasure
  /** Additional direct interfaces discoverable for this domain. */
  capabilities?: (exec: ToolRunContext) => readonly IaxAnalysisCapability[] | Promise<readonly IaxAnalysisCapability[]>
  /** Base algorithm docs for the compose fallback, when the domain can match better than search. */
  baseAlgorithms?: (
    args: { goal: string },
    exec: ToolRunContext,
  ) => readonly IaxAnalysisBaseAlgorithm[] | Promise<readonly IaxAnalysisBaseAlgorithm[]>
}

/** Domain bridge registration for the shared algorithm tools. */
export interface IaxAlgorithmRegistry {
  /**
   * Publish one domain's algorithms until the provider unloads.
   * @param domain - The platform domain served by this bridge.
   * @param provider - The domain's model-facing operations.
   * @returns A disposer that withdraws the provider.
   */
  register(domain: IaxAlgorithmDomain, provider: IaxAlgorithmProvider): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    iaxAlgorithms: IaxAlgorithmRegistry
  }
}

/** Loader row for the shared IAX algorithm catalog. */
export const name = 'iax-algorithm-catalog'
/** The shared tools are published through the profile tool registry. */
export const inject = ['tools']

/** Configuration for the shared algorithm catalog. */
export interface Config {
  /** Local isolation launcher implementing the IAX program protocol. Omit to disable generated Python. */
  isolatedProgramRunner?: string[] | undefined
  /** Deadline for a generated-program run, in milliseconds. */
  programTimeoutMs?: number | undefined
  /** Deadline for runner termination, in milliseconds. */
  programTerminationMs?: number | undefined
  /** Require a discovery task before shared analysis tools execute. Defaults to true. */
  requireTaskGrant?: boolean | undefined
}

/** Cordis validation for the isolated program launcher settings. */
export const Config: z<Config> = z.object({
  isolatedProgramRunner: z.union([z.array(z.string()).min(1), z.const(undefined)]),
  programTimeoutMs: z.union([z.natural().min(1).max(3_600_000), z.const(undefined)]),
  programTerminationMs: z.union([z.natural().min(1).max(60_000), z.const(undefined)]),
  requireTaskGrant: z.union([z.boolean(), z.const(undefined)]),
})

function resolveProgramRunner(config: Config): IsolatedProgramRunner | undefined {
  if (config.isolatedProgramRunner === undefined) return undefined
  const [executable, ...args] = config.isolatedProgramRunner
  if (executable === undefined || !isAbsolute(executable)) {
    throw new HarnessError('isolatedProgramRunner must start with an absolute local executable path.', 'IAX_PROGRAM_CONFIGURATION_INVALID')
  }
  return {
    command: [executable, ...args],
    timeoutMs: config.programTimeoutMs ?? 60_000,
    terminationMs: config.programTerminationMs ?? 3_000,
  }
}

const domainSchema: JsonSchemaNode = { type: 'string', enum: ['iam', 'iac', 'iaa'], description: 'IAM mining, IAC civil, or IAA architecture.' }
const identifier: JsonSchemaNode = { type: 'string', description: 'An ID returned by iax_algorithm_search for this domain.' }
const descriptors: Readonly<Record<'search' | 'describe' | 'run', {
  description: string
  properties: Record<string, JsonSchemaNode>
  required: string[]
}>> = {
  search: {
    description: 'Search local platform algorithms in one domain by keywords or operation. Use iax_algorithm_describe to read the contract of a returned ID.',
    properties: { query: { type: 'string' }, operation: { type: 'string' } },
    required: [],
  },
  describe: {
    description: 'Read the inputs and limits of one local platform algorithm before running it.',
    properties: { id: identifier },
    required: ['id'],
  },
  run: {
    description: 'Run a described platform algorithm locally. Pass business parameters and local project references in arguments. Use the returned summary to answer the task.',
    properties: { id: identifier, arguments: { type: 'object', additionalProperties: true } },
    required: ['id'],
  },
}

/**
 * Publish the shared algorithm, geometry and program tools, the task-scoped analysis
 * discovery entry and the domain registration service.
 * @param ctx - Cordis scope owning the dispatcher and its tool registrations.
 * @param config - Optional deployment-owned program launcher settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const runner = resolveProgramRunner(config)
  const providers = new Map<IaxAlgorithmDomain, IaxAlgorithmProvider>()
  const registry: IaxAlgorithmRegistry = {
    register(domain, provider) {
      if (providers.has(domain)) throw new HarnessError(`The ${domain} algorithm provider is already registered.`, 'IAX_ALGORITHM_DOMAIN_DUPLICATE')
      providers.set(domain, provider)
      return () => {
        if (providers.get(domain) === provider) providers.delete(domain)
      }
    },
  }
  ctx.effect(function* () {
    for (const operation of ['search', 'describe', 'run'] as const) {
      const { description, properties, required } = descriptors[operation]
      const parameters: JsonSchemaNode = {
        type: 'object', properties: { domain: domainSchema, ...properties },
        required: ['domain', ...required], additionalProperties: false,
      }
      yield ctx.tools.register({
        name: `iax_algorithm_${operation}`,
        description,
        parameters: { ...parameters },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(input, exec) {
          exec.signal.throwIfAborted()
          const violations = validateJsonSchemaValue(parameters, input, 'arguments')
          if (violations.length > 0) throw new ToolArgsError(violations.slice(0, 8))
          const { domain, ...args } = input as { domain: IaxAlgorithmDomain }
          const provider = providers.get(domain)
          if (provider === undefined) {
            throw new HarnessError(`Enable the ${domain} algorithm bridge in this profile.`, 'IAX_ALGORITHM_DOMAIN_UNAVAILABLE')
          }
          try {
            return await provider[operation](args, exec)
          } catch (cause) {
            exec.signal.throwIfAborted()
            const code = cause instanceof HarnessError ? cause.code : 'IAX_ALGORITHM_FAILED'
            throw new HarnessError('The local algorithm request failed. Check the project, the described inputs, and the domain bridge setup.', code, { cause })
          }
        },
      })
    }
    yield ctx.tools.register(geometryMeasureTool(providers))
    yield ctx.tools.register(programRunTool(ctx, runner))
    const agentRunTools = new Map<object, () => void>()
    let globalRunDisposer: (() => void) | undefined
    const runToolRef: { current?: ToolDefinition } = {}
    const ensureRunTool = (exec: ToolRunContext): void => {
      const runTool = runToolRef.current
      if (runTool === undefined) return
      const agent = exec.agent as { ctx?: { tools?: { register?: (tool: ToolDefinition) => unknown } } } | undefined
      const tools = agent?.ctx?.tools
      if (agent !== undefined && tools !== undefined && typeof tools.register === 'function') {
        if (agentRunTools.has(agent)) return
        try {
          const dispose = tools.register(runTool)
          agentRunTools.set(agent, typeof dispose === 'function' ? dispose as () => void : () => {})
          return
        } catch {
          return
        }
      }
      if (globalRunDisposer === undefined) {
        const dispose = ctx.tools.register(runTool)
        globalRunDisposer = typeof dispose === 'function' ? dispose as () => void : () => {}
      }
    }
    const [discoverTool, executionTool, guard] = analysisTools(ctx, runner, providers, ensureRunTool, {
      requireTaskGrant: config.requireTaskGrant !== false,
    })
    runToolRef.current = executionTool
    yield ctx.tools.register(discoverTool)
    const guardRegistry = ctx.tools as unknown as { guard?: (check: typeof guard) => (() => void) | undefined }
    if (typeof guardRegistry.guard === 'function') {
      const disposeGuard = guardRegistry.guard(guard)
      if (typeof disposeGuard === 'function') yield disposeGuard
    }
    yield () => {
      for (const dispose of agentRunTools.values()) dispose()
      agentRunTools.clear()
      globalRunDisposer?.()
      globalRunDisposer = undefined
    }
    yield ctx.provide('iaxAlgorithms', registry)
  })
}
