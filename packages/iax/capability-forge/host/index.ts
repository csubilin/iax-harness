import type { Context } from '@deepseek-ai/cordis'
import {
  capabilityAuditTool,
  capabilityCandidatesTool,
  capabilityDistillTool,
  capabilityFreezeTool,
  capabilityScaffoldTool,
  capabilityValidateTool,
  type CapabilityPluginConfig,
  type RawToolDefinition,
} from './tools.js'

/** The id this plugin is known by; it must equal its package and patch row. */
export const name = 'iax-capability-forge'

/** The hard gate: without a tools registry there is nothing to register into. */
export const inject = ['tools']

/**
 * The `ctx.workingDirectory` service, as much of it as this plugin uses.
 *
 * Structural, because a host half cannot import any `@deepseek-ai/*` value: the
 * type is erased by the transpile but the import would still fail to resolve in
 * a profile whose node_modules holds only the linked plugins.
 */
interface WorkingDirectoryService {
  ensure(agent: unknown, signal?: AbortSignal): Promise<string>
}

/** The `ctx.systemPrompt` service, structurally for the same reason. */
interface SystemPromptService {
  section(section: { name: string; order: number; text: string; retirement: string }): () => void
  getSectionOrder(name: string): number
}

/**
 * Platform conventions every IAX session gives its model: generated files use
 * formats the platform can open, and algorithms come from the platform catalog
 * first.
 */
const PLATFORM_CONVENTIONS = [
  'Default files you generate to formats the platform supports: PDF, DOCX, XLSX, PPTX, CSV, images, '
  + 'Markdown/HTML/text, `.iaxp` drawings, and the domain data formats `.iam`/`.iamh`, `.iaa`/`.iaah`, '
  + '`.iac`/`.iach`. Deliver reports with `export_report` (PDF, optionally DOCX) and drawing sheets with '
  + '`export_pdf`; do not convert DOCX to PDF or merge PDF pages with other tools. When the user names '
  + 'no format, pick one the platform can preview or open.',
  'Prefer platform-supported algorithms: search the domain catalog (`iam_algorithm_search`, '
  + '`iac_algorithm_search`, `iaa_algorithm_search`) and read the entry with its `_describe` tool '
  + 'before writing code, then run it with the domain `_algorithm_run` tool or compose it with '
  + '`iam_program_run` / `iam_workflow_run`. Do not re-implement an operation the catalog already '
  + 'provides; write your own implementation or use a third-party library only when the platform '
  + 'has no such algorithm.',
].join('\n\n')

/**
 * No `Config` schema: Cordis passes the row's `config:` through unvalidated when
 * none is declared, and this half cannot import `@deepseek-ai/schemastery`.
 * Fields are read with fallbacks in `tools.ts`.
 */
export function apply(ctx: Context, config: CapabilityPluginConfig = {}): void {
  // A SEAM AND NOT A GATE.  `workingDirectory` is optional: naming it in the
  // static `inject` would stop the whole plugin loading in compositions that
  // mount no session directories, which is exactly the headless/acp profiles
  // these tools are most useful in. With no service the configured workspace is
  // used, and with neither the call must name one.
  let directories: WorkingDirectoryService | undefined
  ctx.inject?.(['workingDirectory'], (scope) => {
    directories = (scope as { workingDirectory?: WorkingDirectoryService }).workingDirectory
    return () => {
      directories = undefined
    }
  })

  const currentWorkspace = async (exec: { agent?: unknown; signal: AbortSignal }) => {
    if (directories === undefined || exec.agent === undefined) return undefined
    return directories.ensure(exec.agent, exec.signal)
  }

  const definitions: RawToolDefinition[] = [
    capabilityCandidatesTool(config, currentWorkspace),
    capabilityScaffoldTool(config, currentWorkspace),
    capabilityDistillTool(config, currentWorkspace),
    capabilityValidateTool(config, currentWorkspace),
    capabilityFreezeTool(config, currentWorkspace),
    capabilityAuditTool(config, currentWorkspace),
  ]
  for (const definition of definitions) {
    ctx.tools.register(definition)
  }

  // Optional like `workingDirectory`: a profile without a prompt registry keeps
  // the tools and simply carries no conventions.
  ctx.inject?.(['systemPrompt'], (scope) => {
    const prompt = (scope as { systemPrompt?: SystemPromptService }).systemPrompt
    if (prompt === undefined) return
    return prompt.section({
      name: 'iax:platform-conventions',
      order: prompt.getSectionOrder('DELIVERABLE_FILE_REFERENCES') + 1,
      text: PLATFORM_CONVENTIONS,
      retirement: 'The IAX platform conventions no longer apply.',
    })
  })
}
