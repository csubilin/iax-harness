import {
  MAX_DRAWING_JSON_BYTES,
  parseConversionReport,
  runNativeToolProcess,
  startNativeToolProcess,
  type NativeToolProcessOutcome,
  type RunningNativeToolProcess,
} from './native-tool-process.js'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'
import {
  resolveDrawingEntityQueryExecutablePath,
  resolveImportExecutablePath,
} from './native-tool-paths.js'
import { resolveMiningImport, type MiningImportRequest } from './mining-import-request.js'

/** What the plugin's patch row may configure. */
export interface ImportPluginConfig {
  /** Where the importers are; the environment still wins over this. */
  toolsDir?: string
  /** How long one import may run before the child is killed. */
  timeoutSeconds?: number
  /** Whether the tools offer `run_in_background`. On unless a deployment says otherwise. */
  enableRunInBackground?: boolean
}

// ---------------------------------------------------------------- the job seam
//
// Structural, for the reason the rest of this file is: a host half resolves no
// `@deepseek-ai/*` value, so `@deepseek-ai/dsh-jobs`'s types are not importable
// even though its service is. These mirror `packages/jobs/jobs/src/types.ts` --
// `JobSourceRead`, `JobOutputSource`, `JobHandle`, `JobHooks`, `JobOutcome` --
// and only the members this plugin touches.

interface JobSourceRead {
  text: string
  nextOffset: number
  lossy: boolean
}

interface JobOutputSource {
  channel?: string
  read(fromByte: number): JobSourceRead
}

interface JobOutcome {
  status: 'completed' | 'killed' | 'failed'
  detail?: string
}

interface JobHandle {
  append(text: string, options?: { channel?: string }): void
  updateProgress(line: string): void
}

interface JobSpec {
  kind: string
  label: string
  owner?: string
  output?: readonly JobOutputSource[]
  run(job: JobHandle): { cancel(reason?: string): void; done: Promise<JobOutcome> }
}

/** The `ctx.jobs` registry, as much of it as this plugin uses. */
export interface JobsRegistry {
  start(spec: JobSpec): string
}

/** The default the windowed host uses, kept the same so both callers agree. */
const DEFAULT_TIMEOUT_SECONDS = 300

// --------------------------------------------------------------- the vocabulary
//
// Structural, and only what this plugin actually emits. A content block is a
// text block; a card is the terminal card or the generic one.

interface TextBlock {
  type: 'text'
  text: string
}

type RenderIntent =
  | { card: 'terminal'; title: string; description?: string; cwd?: string }
  | { card: 'generic'; title: string; kind?: string; rawInput?: unknown; content?: TextBlock[] }

type ResultIntent =
  | { card: 'terminal'; title?: string; output?: string; exitCode?: number; signal?: string }
  | { card: 'generic'; content?: TextBlock[] }

/** A registered tool, in the shape `ctx.tools.register()` consumes. */
export interface RawToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => TextBlock[]
    presentationMeta?: (args: unknown, value: unknown) => unknown
  }
  presentCall?: (args: unknown) => RenderIntent | undefined
  presentResult?: (args: unknown, result: { value?: unknown; content?: unknown[] }) => ResultIntent | undefined
  execute: (args: unknown, exec: { signal: AbortSignal; agent?: { id?: string } }) => Promise<unknown>
}

/** The outcome of an import that ran to a conclusion. */
export interface ForegroundOutcome {
  kind: 'foreground'
  ok: boolean
  out: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  report?: Record<string, unknown>
  stdout: string
  stderr: string
  logTruncated: boolean
}

// ------------------------------------------------------------------- rendering

/**
 * One line saying what happened, and it goes FIRST.
 *
 * Measured rather than assumed: the DWG reader writes a progress percentage to
 * stdout every few tenths of a percent, so a 90 KB drawing produced a result
 * whose first four hundred characters were `Progress: 1.60%`, `2.40%`, `3.19%`
 * and whose actual outcome -- a path, a count, whether it worked -- was
 * somewhere past the truncation point. The counts are already in the report;
 * they belong at the front, where a reader (and a truncating one especially)
 * meets them before the noise.
 *
 * The log still follows in full and is still not parsed: the markers below are
 * the report's keys, never a pattern matched against the child's output.
 */
function summarize(value: ForegroundOutcome): string {
  let status = `failed (exit ${value.exitCode})`
  if (value.timedOut) status = 'timed out'
  else if (value.signal !== null) status = `killed by signal ${value.signal}`
  else if (value.ok) status = 'ok'
  // Forward slashes in what a READER sees, never in what the importer was given:
  // this string is copied into an answer, and a backslash in a markdown link
  // destination is eaten before the link is followed -- see {@link productLink}.
  const product = value.out.replace(/\\/g, '/')
  const counts =
    value.report === undefined
      ? ''
      : Object.entries(value.report)
        .filter(([key]) => key !== 'kind' && key !== 'status')
        .map(([key, count]) => ` ${key}=${typeof count === 'object' ? JSON.stringify(count) : String(count)}`)
        .join('')
  return `${status}: ${product}${counts}`
}

/**
 * The product as one markdown link, spelled so that following it lands on the file.
 *
 * WHY THE RESULT CARRIES A LINK AND NOT ONLY A PATH. Measured 2026-10-09: a model
 * writing the path into its own link wrote `D:/…/workspace\+4120m…iaxp`, and
 * CommonMark eats a backslash before PUNCTUATION -- so `\+` became `+`, the
 * separator in front of the name vanished, and the click asked the Host for a file
 * that has never existed. The user saw "File not found. It may have been moved or
 * deleted." for a file sitting on disk. A POSIX path has no backslash, which is
 * why the same flow on Linux could not show this. Handing over the finished link
 * deletes the step that was lossy.
 *
 * Forward slashes, because they are the one separator that survives both the
 * importer and a markdown destination. The rest is percent-encoded: the four
 * characters that would end the destination early, the space that `<…>` would
 * otherwise have to carry, the `+` that a form decoder reads as a space, and `%`
 * itself, which the harness reads back with `decodeURIComponent`.
 * @param path - the product path as the importer spelled it.
 * @returns the link, ready to be answered with verbatim.
 */
function productLink(path: string): string {
  const slashes = path.replace(/\\/g, '/')
  const name = slashes.slice(slashes.lastIndexOf('/') + 1)
  // The label is link TEXT, and it is what the user reads: only the three
  // characters that would end it are escaped, and nothing is percent-encoded.
  const label = name.replace(/[\\[\]]/g, character => `\\${character}`)
  const destination = slashes.replace(/[%<>#?+ ]/g, character =>
    `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
  return `[${label}](<${destination}>)`
}

/**
 * The child's output as one block of text, in the shape `tool-bash`'s renderer
 * uses, and for the same reason: a model reading a result must be able to see
 * that it failed without parsing prose.
 *
 * `[stderr]` is marked rather than merged because both importers put their
 * diagnosis there while their report goes to stdout, and a reader that could
 * not tell them apart could not tell a refusal from a skip.
 */
function renderOutcome(value: ForegroundOutcome): string {
  let body = value.stdout.replace(/\n+$/, '')
  const err = value.stderr.replace(/\n+$/, '')
  if (err.length > 0) {
    if (body.length > 0) body += '\n'
    body += `[stderr]\n${err}`
  }
  if (body.length === 0) body = '(no output)'
  if (value.logTruncated) body += '\n[output truncated]'
  const markers: string[] = []
  if (value.timedOut) markers.push('[timed out; the importer was killed]')
  if (value.signal !== null) markers.push(`[killed by signal: ${value.signal}]`)
  else if (value.exitCode !== 0) markers.push(`[exit code: ${value.exitCode}]`)
  if (markers.length > 0) body += `\n${markers.join('\n')}`
  // The link only when there is a product: a failed conversion has nothing to
  // open, and a link to a name that was never written is the defect this line
  // exists to prevent.
  const link = value.ok ? `link: ${productLink(value.out)}\n` : ''
  return `${summarize(value)}\n${link}${body}`
}

// -------------------------------------------------------------------- schemas

/** Argument validation for a raw tool, which the registry does not do for us. */
function requireString(args: Record<string, unknown>, key: string, tool: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${tool}: "${key}" is required and must be a non-empty string`)
  }
  return value
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function optionalInteger(args: Record<string, unknown>, key: string, tool: string): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${tool}: "${key}" must be a positive integer`)
  }
  return value
}

/**
 * The path one call writes: `out` when it was given, otherwise the source's own
 * name beside it.
 *
 * `out` USED TO BE REQUIRED, WHICH MADE THE MODEL THE NAMER. Measured 2026-10-09:
 * a user typed 打开dwg文件 for `+4120m中段平面图1.dwg`, the call came back with
 * `out=+4120m_level_plan.iaxp`, and the user -- looking for the same name the
 * platform's own flow implies -- got `no entry at "…+4120m中段平面图1.iaxp"` from
 * the preview, which the harness renders as "File not found. It may have been
 * moved or deleted." The conversion was never wrong; the name was somebody's
 * choice, and a name nobody can predict is a file nobody can click.
 *
 * The default keeps the source's directory and stem and takes the extension from
 * what this tool writes -- never from the source's own, which is the one thing
 * about the name the conversion does change.
 * @param args - the call's arguments.
 * @param extension - the extension of the product this call writes.
 * @returns the path to write, or undefined when neither `out` nor a source to name it after exists.
 */
type DrawingExtension = '.iaxp' | '.pdf' | '.dwg' | '.dxf'

function productPath(args: Record<string, unknown>, extension: DrawingExtension): string | undefined {
  const given = optionalString(args, 'out')
  if (given !== undefined) return given
  const source = optionalString(args, 'source')
  if (source === undefined) return undefined
  // Both separators, because the source may be spelled either way on a Host that
  // accepts both -- and a stem that ends in a dot is no stem at all.
  const cut = Math.max(source.lastIndexOf('/'), source.lastIndexOf('\\'))
  const file = source.slice(cut + 1)
  const stem = file.replace(/\.[^./\\]*$/, '')
  return stem.length === 0 ? undefined : `${source.slice(0, cut + 1)}${stem}${extension}`
}

/** An import that reached a conclusion, whether or not it succeeded. */
const FOREGROUND_ARM = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'ok', 'out', 'exitCode', 'signal', 'timedOut', 'stdout', 'stderr', 'logTruncated'],
  properties: {
    kind: { type: 'string', const: 'foreground' },
    ok: { type: 'boolean', description: 'The importer exited 0, which its contract says means the product was written AND read back.' },
    out: { type: 'string', description: 'The product path: `out` as given, or the source-named default. This is the file to open.' },
    exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    signal: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Set when the importer crashed; a crash is not a failed conversion.' },
    timedOut: { type: 'boolean' },
    report: {
      type: 'object',
      additionalProperties: true,
      description:
        "The importer's own counts, read from <out>.report. Absent when the run failed early enough to write none. " +
        '`lost` is the one to read: it is the model space counted at both ends of the round trip, keyed by class, and ' +
        '`source - lost == reload` holds by construction. `dropped` is the writer\'s own inline account and can be a ' +
        'subset of it. Both maps are open: their keys are class names.',
    },
    stdout: { type: 'string' },
    stderr: { type: 'string' },
    logTruncated: { type: 'boolean' },
  },
}

/**
 * Export a Mining document through the native format registry.
 * @param config - Native executable resolution and timeout configuration.
 * @returns The foreground export tool definition.
 */
export function createMiningExportTool(config: ImportPluginConfig): RawToolDefinition {
  const name = 'export_mine'
  const timeoutMs = (config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000
  return {
    name,
    description:
      'Export Mining geometry from .iam or .iamh to another mining application. ' +
      'Use format "dimine" and a .dmf output for DIMINE points, line segments, 3D polylines, and triangle meshes. ' +
      'The DMF omits project attribute columns. Unsupported geometry, including block models, fails the export unless ' +
      'allowPartial is true. Report skipped geometry and use the result link for the exported file.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'format', 'out'],
      properties: {
        source: { type: 'string', description: 'Absolute path to a Mining .iam or .iamh document.' },
        format: { type: 'string', description: 'Native export format id. Use dimine for .dmf.' },
        out: { type: 'string', description: 'Absolute destination path with the extension required by the format.' },
        allowPartial: { type: 'boolean', description: 'Skip unsupported geometry when true. Defaults to false.' },
        overwrite: { type: 'boolean', description: 'Replace an existing output on success when true. Defaults to false.' },
      },
    },
    output: {
      schema: {
        ...FOREGROUND_ARM,
        properties: {
          ...FOREGROUND_ARM.properties,
          ok: { type: 'boolean', description: 'The completed export was published.' },
          out: { type: 'string', description: 'Absolute destination path.' },
          signal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          report: { type: 'object', additionalProperties: true, description: 'Exported and skipped resource counts.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderOutcome(value as ForegroundOutcome) }],
    },
    presentCall: () => ({ card: 'terminal', title: 'Export Mining geometry' }),
    presentResult: (_args, result) => {
      const value = result.value as ForegroundOutcome | undefined
      if (value?.kind !== 'foreground') return undefined
      const output = renderOutcome(value)
      if (value.signal !== null) return { card: 'terminal', output, signal: value.signal }
      return { card: 'terminal', output, exitCode: value.exitCode ?? 0 }
    },
    async execute(args, exec): Promise<ForegroundOutcome> {
      const record = (args ?? {}) as Record<string, unknown>
      const source = requireString(record, 'source', name)
      const format = requireString(record, 'format', name)
      const out = requireString(record, 'out', name)
      if (!isAbsolute(source) || !['.iam', '.iamh'].includes(extname(source).toLowerCase()))
        throw new Error(`${name}: source must be an absolute path to a .iam or .iamh file`)
      if (!isAbsolute(out) || extname(out) === '') throw new Error(`${name}: out must be an absolute file path with an extension`)
      if (!/^[a-z][a-z0-9-]*$/.test(format)) throw new Error(`${name}: invalid format id`)
      for (const key of ['allowPartial', 'overwrite']) {
        if (record[key] !== undefined && typeof record[key] !== 'boolean')
          throw new Error(`${name}: "${key}" must be a boolean`)
      }
      const commandArguments = ['--source', source, '--format', format, '--out', out]
      if (record.allowPartial === true) commandArguments.push('--allow-partial')
      const outcome = await runNativeToolProcess({
        executablePath: resolveImportExecutablePath('miningExport', config.toolsDir),
        commandArguments,
        conversionOutputPath: out,
        overwrite: record.overwrite === true,
        timeoutMs,
        abortSignal: exec.signal,
      })
      const report = parseConversionReport(outcome.stdout)
      return {
        kind: 'foreground',
        ok: outcome.ok,
        out,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        timedOut: outcome.timedOut,
        report: report.kind === 'miningExport' ? report : undefined,
        stdout: report.kind === 'miningExport' ? '' : outcome.stdout,
        stderr: outcome.stderr,
        logTruncated: outcome.outputTruncated,
      }
    },
  }
}

/** Native --3d-* flags for the export_pdf `threeD` model groups. */
function pdf3dArguments(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value))
    throw new Error('export_pdf: "threeD" must be an array of model groups')
  const args: string[] = []
  for (const [index, item] of value.entries()) {
    const label = `export_pdf: threeD[${index}]`
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      throw new Error(`${label} must be an object`)
    const group = item as Record<string, unknown>
    if (typeof group.source !== 'string' || group.source.length === 0)
      throw new Error(`${label}.source must be a non-empty string`)
    if (!Array.isArray(group.models) || group.models.length === 0 ||
        group.models.some(model => typeof model !== 'string' || model.length === 0))
      throw new Error(`${label}.models must be a non-empty list of model ids or names`)
    if (group.kind !== undefined && (typeof group.kind !== 'string' || group.kind.length === 0))
      throw new Error(`${label}.kind must be a non-empty string when given`)
    if (group.page !== undefined && (!Number.isInteger(group.page) || (group.page as number) < 1))
      throw new Error(`${label}.page must be a positive integer page number`)
    if (group.rect !== undefined) {
      if (!Array.isArray(group.rect) || group.rect.length !== 4 ||
          group.rect.some(number => typeof number !== 'number' || !Number.isFinite(number)) ||
          (group.rect[0] as number) < 0 || (group.rect[1] as number) < 0 ||
          (group.rect[2] as number) <= 0 || (group.rect[3] as number) <= 0)
        throw new Error(`${label}.rect must be [x, y, width, height] in millimetres with positive size`)
    }
    args.push('--3d-source', group.source)
    if (group.kind !== undefined) args.push('--3d-kind', group.kind as string)
    for (const model of group.models as string[]) args.push('--3d-model', model)
    if (group.page !== undefined) args.push('--3d-page', String(group.page))
    if (group.rect !== undefined)
      args.push('--3d-rect', (group.rect as number[]).map(String).join(','))
  }
  return args
}

/** A drawing export that reached a conclusion. There is no report: the product is not read back. */
const EXPORT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'ok', 'out', 'exitCode', 'signal', 'timedOut', 'stdout', 'stderr', 'logTruncated'],
  properties: {
    kind: { type: 'string', const: 'foreground' },
    ok: { type: 'boolean', description: 'The exporter exited 0 and the product was written.' },
    out: { type: 'string', description: 'The product path: `out` as given, or the source-named default. This is the file to open.' },
    exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    signal: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Set when the exporter crashed; a crash is not a failed export.' },
    timedOut: { type: 'boolean' },
    stdout: { type: 'string' },
    stderr: { type: 'string' },
    logTruncated: { type: 'boolean' },
  },
}

/** A report export reached a conclusion; `result` is the platform's structured report result. */
export interface ReportExportOutcome {
  kind: 'foreground'
  ok: boolean
  out: string
  pdf?: string
  docx?: string
  pdfPages?: number
  annotations3d?: number
  pdfBytes?: number
  docxBytes?: number
  layoutVersion?: string
  integrityOk?: boolean
  error?: Record<string, unknown>
  docxError?: string
  result?: Record<string, unknown>
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  stdout: string
  stderr: string
  logTruncated: boolean
}

const REPORT_EXPORT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'ok', 'out', 'exitCode', 'signal', 'timedOut', 'stdout', 'stderr', 'logTruncated'],
  properties: {
    kind: { type: 'string', const: 'foreground' },
    ok: { type: 'boolean', description: 'IaxReportTool completed and the requested product was written.' },
    out: { type: 'string', description: 'The primary product path: PDF, or DOCX when docxOnly is true.' },
    pdf: { type: 'string', description: 'PDF path when a PDF was written.' },
    docx: { type: 'string', description: 'DOCX path when DOCX was written from the same model.' },
    pdfPages: { type: 'integer' },
    annotations3d: { type: 'integer', description: 'Number of native /Subtype /3D annotations written into the PDF.' },
    pdfBytes: { type: 'integer' },
    docxBytes: { type: 'integer' },
    layoutVersion: { type: 'string' },
    integrityOk: { type: 'boolean', description: 'Whether the native PDF readback integrity check passed.' },
    error: { type: 'object', additionalProperties: true, description: 'Platform error {code, category, message, details} when the export failed.' },
    docxError: { type: 'string', description: 'DOCX failure while PDF succeeded; never blocks the PDF.' },
    result: { type: 'object', additionalProperties: true, description: 'The complete structured JSON result from IaxReportTool.' },
    exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    signal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    timedOut: { type: 'boolean' },
    stdout: { type: 'string' },
    stderr: { type: 'string' },
    logTruncated: { type: 'boolean' },
  },
}

function reportProductPath(specPath: string, extension: '.pdf' | '.docx'): string {
  const cut = Math.max(specPath.lastIndexOf('/'), specPath.lastIndexOf('\\'))
  const file = specPath.slice(cut + 1)
  const stem = file.replace(/\.[^./\\]*$/, '')
  return stem.length === 0 ? specPath + extension : `${specPath.slice(0, cut + 1)}${stem}${extension}`
}

/** Validate and serialize the report-document export options accepted by IaxReportTool. */
function reportOptionsJson(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value))
    throw new Error('export_report: "options" must be an object')
  const record = value as Record<string, unknown>
  const allowed = new Set(['baseDir', 'defaultFontPath', 'fontSearchPaths'])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error(`export_report: options.${key} is not supported`)
  }
  const normalized: Record<string, unknown> = {}
  for (const key of ['baseDir', 'defaultFontPath'] as const) {
    const entry = record[key]
    if (entry === undefined || entry === null) continue
    if (typeof entry !== 'string' || entry.length === 0)
      throw new Error(`export_report: options.${key} must be a non-empty string`)
    normalized[key] = entry
  }
  if (record.fontSearchPaths !== undefined && record.fontSearchPaths !== null) {
    if (!Array.isArray(record.fontSearchPaths) ||
        record.fontSearchPaths.some(entry => typeof entry !== 'string' || entry.length === 0))
      throw new Error('export_report: options.fontSearchPaths must be an array of non-empty strings')
    normalized.fontSearchPaths = record.fontSearchPaths
  }
  return JSON.stringify(normalized)
}

function renderReportOutcome(value: ReportExportOutcome): string {
  let status = `failed (exit ${value.exitCode ?? 'unknown'})`
  if (value.timedOut) status = 'timed out'
  else if (value.signal !== null) status = `killed by signal ${value.signal}`
  else if (value.ok) status = 'ok'
  let summary = `${status}: ${value.out.replace(/\\/g, '/')}`
  if (value.pdfPages !== undefined) summary += ` pages=${value.pdfPages}`
  if (value.annotations3d !== undefined) summary += ` annotations_3d=${value.annotations3d}`
  if (value.pdfBytes !== undefined) summary += ` pdf_bytes=${value.pdfBytes}`
  if (value.docxBytes !== undefined) summary += ` docx_bytes=${value.docxBytes}`
  const lines = [summary]
  if (value.ok) {
    if (value.pdf !== undefined) lines.push(`link: ${productLink(value.pdf)}`)
    if (value.docx !== undefined && value.docx !== value.pdf)
      lines.push(`docx: ${productLink(value.docx)}`)
    if (value.pdf === undefined && value.docx === undefined)
      lines.push(`link: ${productLink(value.out)}`)
  }
  if (value.error !== undefined && value.error !== null) {
    const code = typeof value.error.code === 'string' ? value.error.code : 'error'
    const message = typeof value.error.message === 'string' ? value.error.message : JSON.stringify(value.error)
    lines.push(`error: ${code}: ${message}`)
  }
  if (value.docxError !== undefined) lines.push(`docx: ${value.docxError}`)
  if (value.result !== undefined) {
    lines.push(JSON.stringify(value.result, null, 2))
  } else if (value.stdout.trim().length > 0) {
    lines.push(value.stdout.trim())
  }
  const err = value.stderr.trim()
  if (err.length > 0) lines.push(`[stderr]\n${err}`)
  if (value.logTruncated) lines.push('[output truncated]')
  if (value.timedOut) lines.push('[timed out; IaxReportTool was killed]')
  if (value.signal !== null) lines.push(`[killed by signal: ${value.signal}]`)
  else if (value.exitCode !== null && value.exitCode !== 0)
    lines.push(`[exit code: ${value.exitCode}]`)
  return lines.join('\n')
}

/**
 * The canonical value of an import, in the two shapes it has.
 *
 * There is no "it did not run at all" arm: that case throws, because an import
 * that could not be attempted has no exit code to describe it. A non-zero exit
 * IS the foreground arm -- the harness's own rule is that a non-ideal process
 * outcome is a successful tool call whose value says so, and it matters here
 * because a crashed vendor reader is exactly the outcome this whole arrangement
 * exists to survive.
 *
 * The background arm carries the id and nothing else, which is the contract
 * `tool-bash` uses: the model collects the output with `job_output` and stops
 * the work with `job_kill`, and the registry owns the lifetime once the id is
 * published. Prose describing the outcome would be a second, unparseable copy
 * of what those tools already answer.
 */
const IMPORT_OUTPUT_SCHEMA: Record<string, unknown> = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'jobId'],
      properties: {
        kind: { type: 'string', const: 'background' },
        jobId: { type: 'string', description: 'Collect with job_output; stop with job_kill.' },
      },
    },
    FOREGROUND_ARM,
  ],
}

type DrawingImportFormat = 'dwg' | 'dxf' | 'pdf'
type DrawingExportFormat = 'dwg' | 'dxf' | 'pdf'

const DRAWING_IMPORT_FORMATS: Record<DrawingImportFormat, { toolStem: string; noun: string }> = {
  dwg: { toolStem: 'IaxDwgTool', noun: 'DWG' },
  dxf: { toolStem: 'IaxDxfTool', noun: 'DXF' },
  pdf: { toolStem: 'IaxPdfTool', noun: 'PDF' },
}

const DRAWING_EXPORT_FORMATS: Record<DrawingExportFormat, { toolStem: string; verb: string; extension: DrawingExtension }> = {
  dwg: { toolStem: 'IaxDwgTool', verb: '--export', extension: '.dwg' },
  dxf: { toolStem: 'IaxDxfTool', verb: '--export', extension: '.dxf' },
  pdf: { toolStem: 'IaxPdfTool', verb: '--export-pdf', extension: '.pdf' },
}

function importParameters(kind: 'mine' | DrawingImportFormat, extras: Record<string, unknown>): Record<string, unknown> {
  const sourceDescription =
    kind === 'mine'
      ? 'Absolute path to the primary mining file or directory.'
      : `Absolute path to the source .${kind} drawing.`
  const outDescription =
    kind === 'mine'
      ? 'Absolute product path. Required for directories and supplemental files. '
        + 'Single-file imports default beside the source. Block-only 3DMine and Dimine .dmb default to .iamh.'
      : "Where to write the .iaxp, absolute. Omit it and the product keeps the source's own directory and stem, "
        + 'so a drawing the user named is a file the user can find again.'
  return {
    type: 'object',
    additionalProperties: false,
    required: ['source'],
    properties: {
      source: { type: 'string', description: sourceDescription },
      out: { type: 'string', description: outDescription },
      ...extras,
    },
  }
}

// ----------------------------------------------------------------- the plumbing

interface ImportToolSpecification {
  name: string
  description: string
  parameters: Record<string, unknown>
  resolve: (args: Record<string, unknown>) => MiningImportRequest
  /** The command line as a user would read it, for the pending card. */
  formatImportCommandPreview: (args: Record<string, unknown>) => string
}

/** The handle a background import returns, in the shape the schema declares. */
interface BackgroundOutcome {
  kind: 'background'
  jobId: string
}

/** What a job source reads before its producer has started. */
const NOTHING_YET = (fromByte: number): JobSourceRead => ({
  text: '',
  nextOffset: fromByte,
  lossy: false,
})

function isBackground(value: unknown): value is BackgroundOutcome {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'background'
  )
}

function createImportToolDefinition(
  importSpec: ImportToolSpecification,
  config: ImportPluginConfig,
  jobsOf: () => JobsRegistry | undefined,
): RawToolDefinition {
  const timeoutMs = (config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000
  // Offered unless a deployment turns it off, and NOT gated on whether the jobs
  // service has arrived yet: `jobOf` is a lookup because the service can be
  // mounted after this tool is registered, and a parameter set decided at
  // registration would freeze the wrong answer. Whether it can actually run is
  // settled per call, below.
  const backgroundOffered = config.enableRunInBackground ?? true

  /**
   * Put one import on the job registry.
   *
   * The process is started INSIDE `run()`, not before it, and the output sources
   * are therefore lazy: the registry rejects work it cannot own before `run()`
   * runs, and a child spawned outside would then be an orphan nobody holds. The
   * sources read from `importerProcess` when they are pumped, which is after.
   */
  const startBackgroundImport = (
    registry: JobsRegistry,
    executablePath: string,
    commandArguments: readonly string[],
    conversionOutputPath: string,
    overwrite: boolean,
    record: Record<string, unknown>,
    owner: string | undefined,
  ): BackgroundOutcome => {
    let importerProcess: RunningNativeToolProcess | undefined
    const label = importSpec.formatImportCommandPreview(record)
    const jobId = registry.start({
      kind: 'iam-import',
      label,
      ...(owner !== undefined ? { owner } : {}),
      output: [
        { channel: 'stdout', read: fromByte => (importerProcess ?? { readStdout: NOTHING_YET }).readStdout(fromByte) },
        { channel: 'stderr', read: fromByte => (importerProcess ?? { readStderr: NOTHING_YET }).readStderr(fromByte) },
      ],
      run: (job: JobHandle) => {
        job.updateProgress('converting')
        importerProcess = startNativeToolProcess({ executablePath, commandArguments, conversionOutputPath, timeoutMs, overwrite })
        return {
          cancel: () => importerProcess?.cancel(),
          // `done` must not reject, and the registry converts a rejection into
          // `failed` -- which would lose the reason. A child that never spawned
          // is exactly that case, so it is caught and described here.
          done: importerProcess.completion.then(
            (outcome): JobOutcome => ({
              status: outcome.ok ? 'completed' : 'failed',
              detail: summarize({
                kind: 'foreground',
                ok: outcome.ok,
                out: conversionOutputPath,
                exitCode: outcome.exitCode,
                signal: outcome.signal,
                timedOut: outcome.timedOut,
                ...(outcome.conversionReport !== undefined ? { report: outcome.conversionReport } : {}),
                stdout: outcome.stdout,
                stderr: outcome.stderr,
                logTruncated: outcome.outputTruncated,
              }),
            }),
            (error: unknown): JobOutcome => ({
              status: 'failed',
              detail: error instanceof Error ? error.message : String(error),
            }),
          ),
        }
      },
    })
    return { kind: 'background', jobId }
  }

  return {
    name: importSpec.name,
    description: importSpec.description,
    parameters: backgroundOffered
      ? {
        ...importSpec.parameters,
        properties: {
          ...(importSpec.parameters.properties as Record<string, unknown>),
          run_in_background: {
            type: 'boolean',
            description:
                'Return a job id immediately instead of waiting. Collect with job_output, stop with job_kill. ' +
                'The importer still runs as a separate process and the same timeout still kills it if it hangs.',
          },
        },
      }
      : importSpec.parameters,
    output: {
      schema: IMPORT_OUTPUT_SCHEMA,
      render: (_args, value) =>
        isBackground(value)
          ? [
            {
              type: 'text',
              text:
                  `started background job ${value.jobId}. Collect its output with job_output ` +
                  'and stop it with job_kill.',
            },
          ]
          : [{ type: 'text', text: renderOutcome(value as ForegroundOutcome) }],
    },
    // The call IS a command line, so it gets the terminal card -- the same card
    // `tool-bash` uses, so a reader who has seen one of these has seen both.
    // A background call is not a terminal yet, and bash gives that one the
    // generic card for the same reason.
    presentCall: (args) => {
      const record = args as Record<string, unknown>
      if (record.run_in_background === true) {
        return { card: 'generic', title: importSpec.formatImportCommandPreview(record), kind: 'execute' }
      }
      return {
        card: 'terminal',
        title: importSpec.formatImportCommandPreview(record),
        description:
          'Converting in a separate process: the foreign-format readers can crash on some files, and this keeps that away from everything else.',
      }
    },
    presentResult: (_args, result) => {
      const value = result.value
      if (isBackground(value)) {
        return { card: 'generic', content: [{ type: 'text', text: `background job ${value.jobId}` }] }
      }
      if (typeof value !== 'object' || value === null) return undefined
      const outcome = value as ForegroundOutcome
      if (outcome.kind !== 'foreground') return undefined
      const rendered = renderOutcome(outcome)
      // exitCode and signal are mutually exclusive on this card, so a crash
      // reports the signal and not a code the child never produced.
      return outcome.signal !== null
        ? { card: 'terminal', output: rendered, signal: outcome.signal }
        : { card: 'terminal', output: rendered, exitCode: outcome.exitCode ?? 0 }
    },
    async execute(args, exec) {
      const record = (args ?? {}) as Record<string, unknown>
      // Resolved per call and not once at load: a tool that is installed later,
      // or a build that finishes while the harness is up, should be found
      // without a restart -- and the failure names every path it tried.
      const request = importSpec.resolve(record)
      const executablePath = resolveImportExecutablePath(request.kind, config.toolsDir)
      const commandArguments = request.arguments
      const conversionOutputPath = request.output

      if (record.run_in_background === true) {
        // Checked at runtime as well as left out of the schema, because an
        // undeclared key still reaches execute: a model can send one that was
        // never offered, and silently ignoring it would run the import in the
        // foreground while the caller waits for a job id.
        const registry = jobsOf()
        if (!backgroundOffered || registry === undefined) {
          throw new Error(
            `${importSpec.name}: run_in_background is not available. ` +
              (registry === undefined
                ? 'The jobs service is not mounted in this profile.'
                : 'It is disabled by this deployment (enableRunInBackground: false).'),
          )
        }
        // The registry owns the work once the id is published, so a cancel that
        // arrives before that point is the only one this call can honour.
        if (exec.signal.aborted) throw new Error(`${importSpec.name}: cancelled before it started`)
        const owner = (exec as { agent?: { id?: string } }).agent?.id
        return startBackgroundImport(registry, executablePath, commandArguments, conversionOutputPath,
          request.overwrite, record, owner)
      }

      const outcome: NativeToolProcessOutcome = await runNativeToolProcess({
        executablePath,
        commandArguments,
        conversionOutputPath,
        overwrite: request.overwrite,
        timeoutMs,
        abortSignal: exec.signal,
      })
      const value: ForegroundOutcome = {
        kind: 'foreground',
        ok: outcome.ok,
        out: conversionOutputPath,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        timedOut: outcome.timedOut,
        ...(outcome.conversionReport !== undefined ? { report: outcome.conversionReport } : {}),
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        logTruncated: outcome.outputTruncated,
      }
      return value
    },
  }
}

// ------------------------------------------------------------------- the tools

export function createMiningImportTool(
  config: ImportPluginConfig,
  jobsOf: () => JobsRegistry | undefined,
): RawToolDefinition {
  return createImportToolDefinition(
    {
      name: 'import_mine',
      description:
        'Convert Dimine, DataMine, MicroMine, Surpac, MineSight or 3DMine files in an isolated native process. ' +
        'Supply the triangle companion for DataMine .dm and MicroMine .dat point tables. ' +
        'Select MicroMine or Surpac explicitly for .str. Surpac finds the companion of a .dtm beside it. ' +
        'Dimine .dmb and 3DMine .blk can write pageable .iamh block stores. ' +
        'Read report for the conversion counts and copy the result link verbatim.',
      parameters: importParameters('mine', {
        format: {
          type: 'string', enum: ['auto', 'dimine', 'datamine', 'micromine', 'surpac', 'minesight', '3dmine'],
          description: 'Defaults to auto for unambiguous file suffixes. Required for .str and directories.',
        },
        sourceMode: { type: 'string', enum: ['file', 'directory'], description: 'Defaults to file. Directory mode scans recursively.' },
        additionalSources: { type: 'array', items: { type: 'string' },
          description: 'Up to 255 additional absolute files of the same format. Requires out.' },
        companion: { type: 'string', description: 'Absolute triangle-table path for a DataMine .dm or MicroMine .dat point table.' },
        part: {
          type: 'string',
          enum: ['mining', 'drawing'],
          description:
            'Which part of a .dmf or .dmg to write. Ignored for .dmb. Defaults to mining.',
        },
        maxCells: {
          type: 'integer',
          description: 'Cell limit for block models, from 1 to 100,000,000.',
        },
        batchRows: {
          type: 'integer',
          description: 'Rows per block-model batch, from 1 to 65,536.',
        },
        projectId: { type: 'string', description: 'Override the project ID for external mining formats.' },
        projectName: { type: 'string', description: 'Override the project name for external mining formats.' },
        metresPerUnit: { type: 'number',
          description: 'Positive metres per supplied coordinate unit for external formats. Raw coordinates are preserved.' },
        overwrite: { type: 'boolean', description: 'Replace an existing product. Defaults to false for external formats and true for Dimine.' },
      }),
      resolve: resolveMiningImport,
      formatImportCommandPreview: args => `Import mining data: ${String(args.source ?? '?')}`,
    },
    config,
    jobsOf,
  )
}

export function createDrawingImportTool(
  config: ImportPluginConfig,
  jobsOf: () => JobsRegistry | undefined,
  format: DrawingImportFormat,
): RawToolDefinition {
  const spec = DRAWING_IMPORT_FORMATS[format]
  const toolName = `import_${format}`
  const isPdf = format === 'pdf'
  const extras: Record<string, unknown> = {
    project: { type: 'string', description: 'Project id to record on the converted sheet. Defaults to "import".' },
    sheetId: { type: 'string', description: 'Sheet id to record, so the result is identified by design rather than by filename.' },
    revision: { type: 'integer', description: 'Revision number to record on the converted sheet.' },
    viewSpec: { type: 'string', description: 'View specification text to record on the converted sheet.' },
  }
  if (isPdf) {
    extras.page = { type: 'integer', description: 'Page number to import from the PDF, from 1. Defaults to 1.' }
    extras.textAsGeometry = {
      type: 'boolean',
      description: 'Import PDF text as filled glyph outlines instead of MText. Defaults to false.',
    }
  }
  const formatDescription = isPdf
    ? 'A PDF supplies one page: pass `page` for any page but the first, and `textAsGeometry` to convert text to ' +
      'filled glyph outlines instead of MText. Raster images and gradient fills become AcDbRasterImage entities ' +
      'with image sidecars published beside the .iaxp. '
    : `The ${spec.noun} tool is independent of the other drawing formats; use import_${format === 'dwg' ? 'dxf' : 'dwg'} for the other format. `
  return createImportToolDefinition(
    {
      name: toolName,
      description:
        `Convert a ${spec.noun} drawing into this platform's own .iaxp format, in a separate process. ` +
        formatDescription +
        'The product is named after the source unless `out` says otherwise, so the drawing the user asked for by ' +
        'name is the file that appears beside it and can be opened from the sidebar. ' +
        "Answer with the result's `link` line copied verbatim, and never retype the path into a link: a backslash " +
        'in a markdown destination is eaten before the link is followed, and the file it names stops existing. ' +
        'Import is conversion plus a report of what was lost, not a round trip: the model space is counted at both ' +
        'ends of the conversion and the classes that lost objects come back in `report.lost`, by class name and ' +
        'count, with `source - lost == reload` holding by construction. Read `report.lost` rather than the console ' +
        'log: a class the writer never reported -- a proxy entity, a region -- appears there and nowhere else. ' +
        'A non-zero exit is still a completed call -- inspect `signal` to tell a crash from a refusal.',
      parameters: importParameters(format, extras),
      resolve: (args) => {
        const source = requireString(args, 'source', toolName)
        const output = productPath(args, '.iaxp')
        if (output === undefined) throw new Error(`${toolName}: specify out when the source does not have a stem`)
        const argv = ['--import', source, '--out', output]
        if (isPdf) {
          const page = optionalInteger(args, 'page', toolName)
          if (page !== undefined) argv.push('--page', String(page))
          if (args.textAsGeometry !== undefined) {
            if (typeof args.textAsGeometry !== 'boolean')
              throw new Error(`${toolName}: "textAsGeometry" must be a boolean`)
            if (args.textAsGeometry) argv.push('--text-as-geometry')
          }
        }
        const project = optionalString(args, 'project')
        if (project !== undefined) argv.push('--project', project)
        const sheetId = optionalString(args, 'sheetId')
        if (sheetId !== undefined) argv.push('--sheet-id', sheetId)
        const revision = optionalInteger(args, 'revision', toolName)
        if (revision !== undefined) argv.push('--revision', String(revision))
        const viewSpec = optionalString(args, 'viewSpec')
        if (viewSpec !== undefined) argv.push('--view-spec', viewSpec)
        return { kind: format, arguments: argv, output, overwrite: true }
      },
      formatImportCommandPreview: args =>
        `${spec.toolStem} --import ${String(args.source ?? '?')} --out ${productPath(args, '.iaxp') ?? '?'}`,
    },
    config,
    jobsOf,
  )
}

/**
 * Export a .iaxp drawing to DWG, DXF or PDF.
 *
 * Foreground only, unlike the imports: an export has one product and no report,
 * and a caller waiting for a sheet has nothing to collect later.  The PDF tool
 * draws onto an A3 landscape sheet fitted to the drawing extents, so no paper or
 * layout argument is offered -- the sheet is the tool's word, not the caller's.
 */
export function createDrawingExportTool(
  config: ImportPluginConfig,
  format: DrawingExportFormat,
): RawToolDefinition {
  const spec = DRAWING_EXPORT_FORMATS[format]
  const isPdf = format === 'pdf'
  const toolName = `export_${format}`
  const timeoutMs = (config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000
  const pdfDescription =
    'Draw a .iaxp drawing onto an A3 landscape PDF sheet fitted to its extents, in a separate process. ' +
    'The product is named after the source unless `out` says otherwise, and an existing file is replaced. ' +
    'Optionally embed selected 3D models from native IAX 3D data as interactive PRC 3D annotations: pass `threeD` groups, ' +
    'each naming a .iam/.iamh (Mining), .iaa/.iaah (Architecture), or .iac/.iach (Civil) source and one or more model ' +
    'ids or names from it. A Mining model is an element id or exact element name (or a geometry/surface id), as returned ' +
    'by iam_mine_describe; an Architecture/Civil model is a resource id, optionally qualified by `kind` (Architecture: wall, ' +
    'opening, slab, roof, stair, railing, space, zone, structural_member, column_grid, grid_assembly, curtain_wall; ' +
    'Civil: tin, grid, route, pipe_network, site, catchment, pressure_network, control_network). Each group becomes one ' +
    'interactive 3D view, appended as a new A3 page by default or placed on an existing `page` with an optional `rect` in ' +
    'millimetres from the top-left. The PDF 3D preview renders these models interactively. ' +
    'This tool is for a single drawing sheet; for a multi-page structured report (report-document/v1), ' +
    'interactive 3D report views, or DOCX export use export_report instead. ' +
    'Answer with the result\'s `link` line copied verbatim. Import a drawing first with import_dwg, import_dxf or ' +
    'import_pdf; use describe_drawing to inspect what the sheet will contain.'
  const vectorDescription =
    `Write a .iaxp drawing as a ${format.toUpperCase()} file, in a separate process. ` +
    `The ${format.toUpperCase()} tool is independent of the other drawing formats. ` +
    'The product is named after the source unless `out` says otherwise, and an existing file is replaced. ' +
    'Answer with the result\'s `link` line copied verbatim. Use describe_drawing to inspect what the sheet contains.'
  const properties: Record<string, unknown> = {
    source: { type: 'string', description: 'Absolute path to the .iaxp drawing.' },
    out: {
      type: 'string',
      description: `Where to write the ${spec.extension}, absolute. Omit it and the product keeps the source's directory and stem.`,
    },
  }
  if (isPdf) {
    properties.threeD = {
      type: 'array',
      description:
        'Optional 3D model groups to embed as interactive PRC 3D annotations. Each group selects one or more models from ' +
        'one native 3D file and becomes one 3D view.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['source', 'models'],
        properties: {
          source: {
            type: 'string',
            description: 'Absolute path to a native 3D file: .iam/.iamh (Mining), .iaa/.iaah (Architecture), or .iac/.iach (Civil).',
          },
          kind: {
            type: 'string',
            description: 'Optional Architecture or Civil resource kind when the model id is not unique across kinds. Mining ignores kind.',
          },
          models: {
            type: 'array',
            items: { type: 'string' },
            description: 'Model selectors: a Mining element id or exact element name (or a geometry id), or an Architecture/Civil resource id.',
          },
          page: {
            type: 'integer',
            description: '1-based existing PDF page to overlay on; omit to append a new page.',
          },
          rect: {
            type: 'array',
            items: { type: 'number' },
            description: 'Optional [x, y, width, height] in millimetres from the page top-left; defaults to a 10 mm inset.',
          },
        },
      },
    }
  }
  const parameters = {
    type: 'object',
    additionalProperties: false,
    required: ['source'],
    properties,
  }
  return {
    name: toolName,
    description: isPdf ? pdfDescription : vectorDescription,
    parameters,
    output: {
      schema: EXPORT_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderOutcome(value as ForegroundOutcome) }],
    },
    presentCall: (args) => {
      const record = args as Record<string, unknown>
      return {
        card: 'terminal',
        title: `${spec.toolStem} ${spec.verb} ${String(record.source ?? '?')} --out ${productPath(record, spec.extension) ?? '?'}`,
        description: isPdf ? 'Drawing the sheet in a separate process.' : 'Exporting the drawing in a separate process.',
      }
    },
    presentResult: (_args, result) => {
      const value = result.value
      if (typeof value !== 'object' || value === null) return undefined
      const outcome = value as ForegroundOutcome
      if (outcome.kind !== 'foreground') return undefined
      const rendered = renderOutcome(outcome)
      return outcome.signal !== null
        ? { card: 'terminal', output: rendered, signal: outcome.signal }
        : { card: 'terminal', output: rendered, exitCode: outcome.exitCode ?? 0 }
    },
    async execute(args, exec) {
      const record = (args ?? {}) as Record<string, unknown>
      const source = requireString(record, 'source', toolName)
      const out = productPath(record, spec.extension)
      if (out === undefined) throw new Error(`${toolName}: source must name a file`)
      const modelArguments = isPdf ? pdf3dArguments(record.threeD) : []
      // Resolved per call for the same reason the importers are: a build that
      // finishes while the Harness is up is found without a restart.
      const executablePath = resolveImportExecutablePath(format, config.toolsDir)
      const outcome: NativeToolProcessOutcome = await runNativeToolProcess({
        executablePath,
        commandArguments: [spec.verb, source, '--out', out, ...modelArguments],
        conversionOutputPath: out,
        overwrite: true,
        timeoutMs,
        abortSignal: exec.signal,
      })
      return {
        kind: 'foreground',
        ok: outcome.ok,
        out,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        timedOut: outcome.timedOut,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        logTruncated: outcome.outputTruncated,
      }
    },
  }
}

/**
 * Export a structured report-document/v1 JSON model as the platform's final PDF
 * (with native PRC 3D annotations) and, optionally, an editable DOCX from the
 * same model.
 *
 * This is the platform's report pipeline, not a drawing sheet exporter or a
 * DOCX converter: layout, Chinese font embedding, mixed A4/A3 pages, tables,
 * images and /Subtype /3D annotations are written directly by IaxReportTool.
 * Prefer it for report PDF/DOCX deliverables; never route PDF through an
 * external DOCX converter or PDF merge tool.
 */
export function createReportExportTool(config: ImportPluginConfig): RawToolDefinition {
  const timeoutMs = (config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000
  const executableName = 'IaxReportTool'
  const preview = (args: Record<string, unknown>): string => {
    const spec = String(args.spec ?? '?')
    const docxOnly = args.docxOnly === true
    const ext = docxOnly ? '.docx' : '.pdf'
    const out = optionalString(args, 'out') ?? reportProductPath(spec, ext)
    const docx = optionalString(args, 'docx')
    return `IaxReportTool${docxOnly ? ' --docx-only' : ''} --spec ${spec} --out ${out}` +
      (!docxOnly && docx !== undefined ? ` --docx ${docx}` : '')
  }
  return {
    name: 'export_report',
    description:
      'Export one report-document/v1 JSON report model with the platform\'s native IaxReportTool in a single call. ' +
      'It lays out the report, embeds Chinese fonts, writes mixed A4/A3 pages with tables and images, and places native ' +
      'PRC 3D model annotations directly into the final PDF; optionally it also exports an editable DOCX from the same model. ' +
      'PREFER this tool for report PDF, interactive 3D PDF, or DOCX deliverables: do not create a DOCX and convert it with ' +
      'Word/LibreOffice, do not merge PDFs with pypdf, and do not use export_pdf (the drawing-sheet exporter) for long-form reports. ' +
      'DOCX is optional and its failure never blocks the PDF. The spec must follow report-document/v1 ' +
      '(IAX Report/Schema/report-document-v1.schema.json and Report/README.zh-CN.md); paths inside the spec are relative to baseDir ' +
      '(the spec directory unless options.baseDir is set). Answer with the result\'s link line copied verbatim.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['spec'],
      properties: {
        spec: {
          type: 'string',
          description: 'Absolute path to the report-document/v1 JSON spec.',
        },
        out: {
          type: 'string',
          description: 'Absolute output path. Defaults to the spec stem beside the spec: .pdf, or .docx when docxOnly is true. ' +
            'An existing output is replaced atomically only after the new file passes integrity checks.',
        },
        docx: {
          type: 'string',
          description: 'Optional absolute DOCX path exported from the same model beside the PDF. Cannot be combined with docxOnly; ' +
            'a DOCX failure is reported in docxError and never prevents the PDF.',
        },
        docxOnly: {
          type: 'boolean',
          description: 'When true, export only DOCX to `out` and write no PDF. Defaults to false (PDF primary, optional DOCX).',
        },
        options: {
          type: 'object',
          additionalProperties: false,
          description: 'Optional host options for the report export; paths inside the spec stay relative to baseDir.',
          properties: {
            baseDir: {
              type: 'string',
              description: 'Directory that relative font, image and 3D model source paths in the spec resolve against; defaults to the spec directory.',
            },
            defaultFontPath: {
              type: 'string',
              description: 'Absolute path to a host-provided Chinese TrueType font used when the spec does not declare fonts.',
            },
            fontSearchPaths: {
              type: 'array',
              items: { type: 'string' },
              description: 'Host directories searched for default Chinese TrueType fonts.',
            },
          },
        },
      },
    },
    output: {
      schema: REPORT_EXPORT_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderReportOutcome(value as ReportExportOutcome) }],
    },
    presentCall: (args) => {
      const record = (args ?? {}) as Record<string, unknown>
      return {
        card: 'terminal',
        title: preview(record),
        description: 'Generating the final report with the platform report pipeline.',
      }
    },
    presentResult: (_args, result) => {
      const value = result.value
      if (typeof value !== 'object' || value === null) return undefined
      const outcome = value as ReportExportOutcome
      if (outcome.kind !== 'foreground') return undefined
      const rendered = renderReportOutcome(outcome)
      return outcome.signal !== null
        ? { card: 'terminal', output: rendered, signal: outcome.signal }
        : { card: 'terminal', output: rendered, exitCode: outcome.exitCode ?? 0 }
    },
    async execute(rawArguments, executionContext) {
      const record = (rawArguments ?? {}) as Record<string, unknown>
      const spec = requireString(record, 'spec', 'export_report')
      if (!isAbsolute(spec)) throw new Error(`export_report: "spec" must be an absolute path, got ${JSON.stringify(spec)}`)
      if (!existsSync(spec) || !statSync(spec).isFile())
        throw new Error(`export_report: no such spec file: ${spec}`)
      if (record.docxOnly !== undefined && typeof record.docxOnly !== 'boolean')
        throw new Error('export_report: "docxOnly" must be a boolean')
      const docxOnly = record.docxOnly === true
      const outArgument = optionalString(record, 'out')
      if (outArgument !== undefined && !isAbsolute(outArgument))
        throw new Error(`export_report: "out" must be an absolute path, got ${JSON.stringify(outArgument)}`)
      const out = outArgument ?? reportProductPath(spec, docxOnly ? '.docx' : '.pdf')
      const docxArgument = optionalString(record, 'docx')
      if (docxArgument !== undefined && !isAbsolute(docxArgument))
        throw new Error(`export_report: "docx" must be an absolute path, got ${JSON.stringify(docxArgument)}`)
      if (docxOnly && docxArgument !== undefined)
        throw new Error('export_report: "docx" cannot be combined with docxOnly; `out` is the DOCX path in that mode')
      const optionsText = reportOptionsJson(record.options)

      const scratch = mkdtempSync(join(tmpdir(), 'iam-report-'))
      const resultPath = join(scratch, 'result.json')
      const optionsPath = join(scratch, 'options.json')
      try {
        if (optionsText !== undefined) writeFileSync(optionsPath, `${optionsText}\n`, 'utf8')
        let commandArguments: string[]
        if (docxOnly) {
          commandArguments = ['--docx-only', '--spec', spec, '--out', out, '--result', resultPath]
        } else {
          commandArguments = ['--spec', spec, '--out', out, '--result', resultPath]
          if (docxArgument !== undefined) commandArguments.push('--docx', docxArgument)
        }
        if (optionsText !== undefined) commandArguments.push('--options', optionsPath)
        const executablePath = resolveImportExecutablePath('report', config.toolsDir)
        const outcome: NativeToolProcessOutcome = await runNativeToolProcess({
          executablePath,
          commandArguments,
          timeoutMs,
          abortSignal: executionContext.signal,
        })
        let parsed: Record<string, unknown> | undefined
        if (existsSync(resultPath)) {
          try {
            const value = JSON.parse(readFileSync(resultPath, 'utf8')) as unknown
            if (typeof value === 'object' && value !== null && !Array.isArray(value))
              parsed = value as Record<string, unknown>
          } catch {
            parsed = undefined
          }
        }
        if (outcome.ok && parsed === undefined) {
          throw new Error(
            `export_report: ${executableName} exited 0 without a readable result JSON at ${resultPath}`,
          )
        }
        const platformOk = outcome.ok && parsed?.ok === true
        let error: Record<string, unknown> | undefined
        if (parsed !== undefined && parsed.ok === false &&
            typeof parsed.error === 'object' && parsed.error !== null && !Array.isArray(parsed.error))
          error = parsed.error as Record<string, unknown>
        let docxResult: Record<string, unknown> | undefined
        if (parsed !== undefined && typeof parsed.docx === 'object' &&
            parsed.docx !== null && !Array.isArray(parsed.docx))
          docxResult = parsed.docx as Record<string, unknown>
        const docxSucceeded = docxResult !== undefined && docxResult.ok === true
        let docxError: string | undefined
        if (docxResult !== undefined && docxResult.ok !== true && docxArgument !== undefined) {
          const nested = typeof docxResult.error === 'object' && docxResult.error !== null
            ? docxResult.error as Record<string, unknown> : undefined
          if (nested !== undefined)
            docxError = `${String(nested.code ?? 'docx_write_failed')}: ${String(nested.message ?? '')}`.trim()
          else
            docxError = 'DOCX export failed'
        }
        let pdfPath: string | undefined
        if (!docxOnly && platformOk) pdfPath = out
        let docxPath: string | undefined
        if (docxOnly) {
          if (platformOk) docxPath = out
        } else if (docxSucceeded && docxArgument !== undefined && existsSync(docxArgument)) {
          docxPath = docxArgument
        }
        let pdfBytes: number | undefined
        if (!docxOnly && typeof parsed?.file_bytes === 'number') pdfBytes = parsed.file_bytes
        let docxBytes: number | undefined
        if (docxOnly && typeof parsed?.file_bytes === 'number') docxBytes = parsed.file_bytes
        else if (docxResult !== undefined && typeof docxResult.file_bytes === 'number')
          docxBytes = docxResult.file_bytes
        const numberOf = (value: unknown): number | undefined =>
          typeof value === 'number' && Number.isFinite(value) ? value : undefined
        const pdfPages = numberOf(parsed?.pdf_pages)
        const annotations3d = numberOf(parsed?.annotations_3d)
        const layoutVersion = typeof parsed?.layout_version === 'string' ? parsed.layout_version : undefined
        let integrityOk: boolean | undefined
        if (parsed?.integrity !== undefined)
          integrityOk = (parsed.integrity as { ok?: unknown }).ok === true
        const reportOutcome: ReportExportOutcome = {
          kind: 'foreground',
          ok: platformOk,
          out,
          ...(pdfPath !== undefined ? { pdf: pdfPath } : {}),
          ...(docxPath !== undefined ? { docx: docxPath } : {}),
          ...(pdfPages !== undefined ? { pdfPages } : {}),
          ...(annotations3d !== undefined ? { annotations3d } : {}),
          ...(pdfBytes !== undefined ? { pdfBytes } : {}),
          ...(docxBytes !== undefined ? { docxBytes } : {}),
          ...(layoutVersion !== undefined ? { layoutVersion } : {}),
          ...(integrityOk !== undefined ? { integrityOk } : {}),
          ...(error !== undefined ? { error } : {}),
          ...(docxError !== undefined ? { docxError } : {}),
          ...(parsed !== undefined ? { result: parsed } : {}),
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          timedOut: outcome.timedOut,
          stdout: outcome.stdout,
          stderr: outcome.stderr,
          logTruncated: outcome.outputTruncated,
        }
        return reportOutcome
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
    },
  }
}

const DRAWING_COUNT_NAMES = ['entities', 'layers', 'blocks', 'styles', 'layouts'] as const

function corpusRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Project drawing counts and entity classes without text, handles, or coordinates. */
function projectDrawingCorpus(value: unknown) {
  const root = corpusRecord(value)
  const rawCounts = corpusRecord(root?.counts)
  const counts: Record<string, number> = {}
  for (const name of DRAWING_COUNT_NAMES) {
    const count = rawCounts?.[name]
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) counts[name] = count
  }
  const metrics: Record<string, unknown> = {}
  if (Object.keys(counts).length > 0) metrics.counts = counts
  const entities = root?.entities
  let summary = 'Drawing structure summary.'
  if (Array.isArray(entities)) {
    const classes: Record<string, number> = {}
    for (const entity of entities) {
      const name = corpusRecord(entity)?.class
      const category = typeof name === 'string' && /^AcDb[A-Za-z0-9]{1,40}$/u.test(name) ? name : 'other'
      if (classes[category] === undefined && Object.keys(classes).length >= 31) {
        classes.other = (classes.other ?? 0) + 1
      } else {
        classes[category] = (classes[category] ?? 0) + 1
      }
    }
    metrics.entity_count = entities.length
    metrics.classes = classes
    summary = `Drawing entity page with ${entities.length} entities.`
  }
  return {
    schema: 'iax.model-corpus/1',
    source: { kind: 'tool', id: 'describe_drawing' },
    summary,
    ...(Object.keys(metrics).length === 0 ? {} : { metrics }),
  }
}

/**
 * Describe a drawing's file structure or query its entities. A live document
 * or selection uses the provider attached by Views. A file query uses the
 * native entity query executable and reads its temporary JSON response.
 */
export function createDrawingDescriptionTool(
  config: ImportPluginConfig, policyActive?: () => boolean,
  resolveFile?: (sessionId: string, path: string) => Promise<string>,
): RawToolDefinition {
  const timeoutMs = (config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000
  return {
    name: 'describe_drawing',
    get description() {
      return policyActive?.() === true
        ? 'Summarize drawing structure or report entity counts and classes from a workspace .iaxp file, current drawing, or live selection.'
        : 'Read drawing structure or entities from a .iaxp file, the current drawing document, or the live view selection.'
    },
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['source'],
      properties: {
        source: { type: 'string', description: 'file, document, or selection. An absolute .iaxp path also selects file.' },
        path: { type: 'string', description: 'Absolute .iaxp path when source=file.' },
        scope: {
          type: 'string', enum: ['structure', 'entities'],
          description: 'Files default to structure; document/selection default to entities. Structure uses the existing file projection.',
        },
        class: { type: 'string', description: 'Optional serialized entity class filter, such as AcDbText.' },
        layer: { type: 'string', description: 'Optional exact layer name filter.' },
        bbox: {
          type: 'array', items: { type: 'number' },
          description: 'Optional [minX,minY,minZ,maxX,maxY,maxZ] model-space bounds.',
        },
        limit: { type: 'integer', description: 'Entity page size, from 1 to 5000. Defaults to 1000.' },
        after_handle: { type: 'string', description: 'Continue after page.next_after_handle, including its block instance path.' },
        document_digest: { type: 'string', description: 'Required with after_handle: copy the same source previous page token verbatim. Scoped to source and font environment; use origin_digest for the loaded-file identity.' },
        selection_version: { type: 'integer', description: 'For selection pagination, copy the nonnegative selection_version from the previous page.' },
        expand_blocks: { type: 'boolean', default: true, description: 'Recursively expand block references with instance transforms.' },
        max_bytes: { type: 'integer', description: 'Maximum JSON bytes per page, from 4096 to 67108864. Defaults to 4 MiB.' },
        verbose: { type: 'boolean', description: 'Include the fuller projection, not only the summary.' },
      },
    },
    output: {
      // Annotation-only, which the schema subset accepts as unconstrained JSON:
      // the projection is the platform's own and its shape is not this plugin's
      // to declare. Declaring it field by field would be a second copy of a
      // format that already has one owner.
      schema: { description: "The platform's text projection of the drawing, parsed." },
      render: (_args, value) => [
        { type: 'text', text: JSON.stringify(value, null, 2) ?? String(value) },
      ],
    },
    presentCall: (args) => {
      const record = args as Record<string, unknown>
      return {
        card: 'terminal',
        title: record.scope === 'entities' || record.source === 'document' || record.source === 'selection' ? `Drawing entities: ${String(record.path ?? record.source ?? '?')}`
          : `IaxDrawingQuery --describe ${String(record.path ?? record.source ?? '?')}`,
        description: 'Reading the drawing, not converting it.',
      }
    },
    async execute(rawArguments, executionContext) {
      const toolArguments = (rawArguments ?? {}) as Record<string, unknown>
      const requestedSource = requireString(toolArguments, 'source', 'describe_drawing')
      const isLiveViewSource = requestedSource === 'document' || requestedSource === 'selection'
      const fileArgument = requestedSource === 'file' ? requireString(toolArguments, 'path', 'describe_drawing') : requestedSource
      const scope = toolArguments.scope ?? (isLiveViewSource ? 'entities' : 'structure')
      if (scope !== 'structure' && scope !== 'entities')
        throw new Error('describe_drawing: scope must be structure or entities')
      const policy = policyActive?.() === true
      const finalize = (value: unknown): unknown => {
        if (!policy) return value
        const error = corpusRecord(corpusRecord(value)?.error)
        if (error !== undefined) {
          const message = typeof error.message === 'string' ? error.message : 'the drawing view is unavailable'
          throw new Error(`describe_drawing: ${message}`)
        }
        return { ok: true, corpus: projectDrawingCorpus(value) }
      }
      const includeFullStructure = toolArguments.verbose === true
      if (isLiveViewSource) {
        if (scope !== 'entities') throw new Error('describe_drawing: document/selection sources require scope=entities; use source=file for the existing structure projection.')
        const queryLiveDrawingEntities = (globalThis as unknown as {
          __iamDrawingEntityQuery?: (queryArguments: Record<string, unknown>, executionContext: unknown) => Promise<unknown>
        }).__iamDrawingEntityQuery
        if (queryLiveDrawingEntities === undefined)
          return finalize({ error: { code: 'no_view', message: '没有挂载视图；请先打开图纸视图，或用 source="file" 和 path 查询 .iaxp。' } })
        return finalize(await queryLiveDrawingEntities(toolArguments, executionContext))
      }
      let drawingPath = fileArgument
      if (policy) {
        const id = executionContext.agent?.id
        if (resolveFile === undefined || id === undefined) throw new Error('Choose a drawing inside the current Session workspace.')
        drawingPath = await resolveFile(id, fileArgument)
      }
      const executablePath = resolveDrawingEntityQueryExecutablePath(config.toolsDir)
      if (scope === 'entities') {
        const temporaryQueryDirectory = mkdtempSync(join(tmpdir(), 'iax-drawing-query-'))
        const entityPagePath = join(temporaryQueryDirectory, 'entities.json')
        try {
          const maximumEntitiesPerPage = optionalInteger(toolArguments, 'limit', 'describe_drawing') ?? 1000
          if (maximumEntitiesPerPage > 5000) throw new Error('describe_drawing: limit must not exceed 5000')
          const commandArguments = [drawingPath, '--out', entityPagePath, '--limit', String(maximumEntitiesPerPage)]
          const entityClassName = optionalString(toolArguments, 'class')
          const layerName = optionalString(toolArguments, 'layer')
          const afterEntityCursor = optionalString(toolArguments, 'after_handle')
          const expectedPaginationDigest = optionalString(toolArguments, 'document_digest')
          if (expectedPaginationDigest) commandArguments.push('--document-digest', expectedPaginationDigest)
          if (toolArguments.expand_blocks !== undefined && typeof toolArguments.expand_blocks !== 'boolean')
            throw new Error('describe_drawing: expand_blocks must be boolean')
          if (toolArguments.expand_blocks === false) commandArguments.push('--no-expand-blocks')
          const maximumResponseBytes = optionalInteger(toolArguments, 'max_bytes', 'describe_drawing') ?? 4 * 1024 * 1024
          if (maximumResponseBytes < 4096 || maximumResponseBytes > MAX_DRAWING_JSON_BYTES)
            throw new Error('describe_drawing: max_bytes must be between 4096 and 67108864')
          commandArguments.push('--max-bytes', String(maximumResponseBytes))
          if (entityClassName) commandArguments.push('--class', entityClassName)
          if (layerName) commandArguments.push('--layer', layerName)
          if (afterEntityCursor) commandArguments.push('--after', afterEntityCursor)
          if (toolArguments.bbox !== undefined) {
            const worldBounds = toolArguments.bbox
            if (!Array.isArray(worldBounds) || worldBounds.length !== 6 ||
                worldBounds.some(coordinate => typeof coordinate !== 'number' || !Number.isFinite(coordinate)))
              throw new Error('describe_drawing: bbox must contain six finite numbers')
            commandArguments.push('--bbox', ...worldBounds.map(String))
          }
          const queryOutcome = await runNativeToolProcess({
            executablePath, commandArguments, timeoutMs,
            abortSignal: executionContext.signal, streamCaptureLimitBytes: MAX_DRAWING_JSON_BYTES,
          })
          if (!queryOutcome.ok)
            throw new Error(`describe_drawing: entity query failed (exit ${queryOutcome.exitCode ?? 'signal ' + queryOutcome.signal})\n` +
              renderOutcome({ kind: 'foreground', ok: false, out: drawingPath,
                exitCode: queryOutcome.exitCode, signal: queryOutcome.signal, timedOut: queryOutcome.timedOut,
                stdout: queryOutcome.stdout, stderr: queryOutcome.stderr, logTruncated: queryOutcome.outputTruncated }))
          const entityPageByteCount = statSync(entityPagePath).size
          if (entityPageByteCount > MAX_DRAWING_JSON_BYTES)
            throw new Error(`describe_drawing: entity result is ${entityPageByteCount} bytes, above the ${MAX_DRAWING_JSON_BYTES} byte limit; narrow the query with filters.`)
          try { return finalize(JSON.parse(readFileSync(entityPagePath, 'utf8')) as unknown) }
          catch { throw new Error('describe_drawing: IaxDrawingQuery wrote invalid JSON') }
        } finally {
          rmSync(temporaryQueryDirectory, { recursive: true, force: true })
        }
      }
      // No conversion output path: a describe run names no product, so there is no `.report`
      // sidecar to read and nothing beside the drawing to clean up. Passing a
      // made-up path would have the converter looking for a note about a run
      // that never writes one.
      const outcome = await runNativeToolProcess({
        executablePath,
        commandArguments: includeFullStructure ? ['--describe', drawingPath, '--verbose'] : ['--describe', drawingPath],
        timeoutMs,
        abortSignal: executionContext.signal,
        // Here stdout IS the answer, so the log bound would corrupt it rather
        // than shorten it -- measured, a 5,725-entity drawing projects to 700 KB
        // and the first version of this file truncated it and then reported a
        // JSON parse error, blaming the tool for this plugin's cap.
        streamCaptureLimitBytes: MAX_DRAWING_JSON_BYTES,
      })
      if (outcome.outputTruncated) {
        // Named rather than left to surface as a parse error: the caller can act
        // on "the projection is larger than N bytes", and cannot on "invalid
        // JSON, first line: {".
        throw new Error(
          `describe_drawing: the projection of ${drawingPath} exceeds ${MAX_DRAWING_JSON_BYTES} bytes and ` +
            'was not returned whole. Retry without `verbose`.',
        )
      }
      if (!outcome.ok) {
        throw new Error(
          `describe_drawing: the drawing could not be read (exit ${outcome.exitCode ?? 'signal ' + outcome.signal})\n` +
            renderOutcome({
              kind: 'foreground',
              ok: false,
              out: drawingPath,
              exitCode: outcome.exitCode,
              signal: outcome.signal,
              timedOut: outcome.timedOut,
              stdout: outcome.stdout,
              stderr: outcome.stderr,
              logTruncated: outcome.outputTruncated,
            }),
        )
      }
      try {
        return finalize(JSON.parse(outcome.stdout) as unknown)
      } catch {
        // Loud, not silent: a projection that is not JSON is a finding about the
        // tool, and returning the text as if it were the document would hide it.
        throw new Error(
          'describe_drawing: expected strict JSON from --describe and got something else. First line: ' +
            JSON.stringify(outcome.stdout.split('\n', 1)[0] ?? ''),
        )
      }
    },
  }
}

const DRAWING_STATS_PAGE_LIMIT = 20
const DRAWING_STATS_PAGE_SIZE = 5000
const DRAWING_STATS_RECORD_LIMIT = 50

/** Run the native entity query over every page up to the bounded entity budget. */
async function queryDrawingStatsEntities(
  config: ImportPluginConfig, drawingPath: string, timeoutMs: number, signal: AbortSignal,
): Promise<{ entities: Record<string, unknown>[]; examined: number; complete: boolean }> {
  const executablePath = resolveDrawingEntityQueryExecutablePath(config.toolsDir)
  const entities: Record<string, unknown>[] = []
  let after: string | undefined
  let digest: string | undefined
  let examined = 0
  let complete = false
  for (let page = 0; page < DRAWING_STATS_PAGE_LIMIT; page++) {
    const scratch = mkdtempSync(join(tmpdir(), 'iax-drawing-stats-'))
    const output = join(scratch, 'entities.json')
    try {
      const arguments_ = [drawingPath, '--out', output, '--limit', String(DRAWING_STATS_PAGE_SIZE)]
      if (after !== undefined) arguments_.push('--after', after)
      if (digest !== undefined) arguments_.push('--document-digest', digest)
      const outcome = await runNativeToolProcess({
        executablePath, commandArguments: arguments_, timeoutMs,
        abortSignal: signal, streamCaptureLimitBytes: MAX_DRAWING_JSON_BYTES,
      })
      if (!outcome.ok)
        throw new Error(`iam_drawing_stats: entity query failed (exit ${outcome.exitCode ?? 'signal ' + outcome.signal})`)
      if (statSync(output).size > MAX_DRAWING_JSON_BYTES)
        throw new Error('iam_drawing_stats: entity page exceeded the JSON byte limit')
      const root = corpusRecord(JSON.parse(readFileSync(output, 'utf8')) as unknown)
      if (root === undefined) throw new Error('iam_drawing_stats: entity query wrote invalid JSON')
      const counts = corpusRecord(root.counts)
      if (counts !== undefined && typeof counts.examined === 'number' && Number.isFinite(counts.examined))
        examined = counts.examined
      const list = Array.isArray(root.entities) ? root.entities : []
      for (const item of list) {
        const entity = corpusRecord(item)
        if (entity !== undefined) entities.push(entity)
      }
      const pageInfo = corpusRecord(root.page)
      const next = typeof pageInfo?.next_after_handle === 'string' && pageInfo.next_after_handle.length > 0
        ? pageInfo.next_after_handle : undefined
      if (next === undefined) { complete = true; break }
      if (next === after) break
      after = next
      digest = typeof root.document_digest === 'string' ? root.document_digest : undefined
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }
  return { entities, examined, complete }
}

function drawingPoint(value: unknown): [number, number, number] | undefined {
  if (!Array.isArray(value) || value.length < 2) return undefined
  const x = value[0], y = value[1], z = value.length > 2 ? value[2] : 0
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return undefined
  return [x, y, typeof z === 'number' && Number.isFinite(z) ? z : 0]
}

function drawingEntityMetrics(entity: Record<string, unknown>): { length: number; area: number } {
  const geometry = corpusRecord(entity.geometry)
  if (geometry === undefined) return { length: 0, area: 0 }
  const type = geometry.type
  if (type === 'line') {
    const start = drawingPoint(geometry.start)
    const end = drawingPoint(geometry.end)
    if (start === undefined || end === undefined) return { length: 0, area: 0 }
    return { length: Math.hypot(end[0] - start[0], end[1] - start[1], end[2] - start[2]), area: 0 }
  }
  if (type === 'polyline') {
    const raw = Array.isArray(geometry.vertices) ? geometry.vertices : []
    const points = raw.map(drawingPoint).filter((point): point is [number, number, number] => point !== undefined)
    let length = 0
    for (let index = 1; index < points.length; index++) {
      const first = points[index - 1]!, second = points[index]!
      length += Math.hypot(second[0] - first[0], second[1] - first[1], second[2] - first[2])
    }
    const closed = geometry.closed === true
    if (closed && points.length >= 3) {
      const first = points[0]!, last = points[points.length - 1]!
      length += Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2])
    }
    let area = 0
    if (closed && points.length >= 3) {
      let twice = 0
      for (let index = 0; index < points.length; index++) {
        const first = points[index]!, second = points[(index + 1) % points.length]!
        twice += first[0] * second[1] - second[0] * first[1]
      }
      area = Math.abs(twice) * 0.5
    }
    return { length, area }
  }
  if (type === 'circle') {
    const radius = geometry.radius
    if (typeof radius === 'number' && Number.isFinite(radius) && radius > 0)
      return { length: 2 * Math.PI * radius, area: Math.PI * radius * radius }
  }
  return { length: 0, area: 0 }
}

function drawingEntityDimension(entity: Record<string, unknown>, dimension: 'class' | 'layer' | 'block'): string | undefined {
  if (dimension === 'class') return typeof entity.class === 'string' && entity.class.length > 0 ? entity.class : 'unknown'
  if (dimension === 'layer') return typeof entity.layer === 'string' && entity.layer.length > 0 ? entity.layer : 'unknown'
  if (entity.is_block_reference === true) {
    const blockPath = Array.isArray(entity.block_path) ? entity.block_path : []
    const last = blockPath[blockPath.length - 1]
    return typeof last === 'string' && last.length > 0 ? last : 'block'
  }
  return undefined
}

function drawingEntityKey(entity: Record<string, unknown>): string {
  const blockPath = Array.isArray(entity.block_path) ? entity.block_path.map(String).join('/') : ''
  const handle = typeof entity.handle === 'string' ? entity.handle : String(entity.file_record_index ?? '')
  return `${blockPath}|${handle}`
}

function drawingStatsResult(
  operation: 'stats' | 'diff', entities: Record<string, unknown>[], examined: number, complete: boolean,
  other?: { entities: Record<string, unknown>[]; examined: number; complete: boolean },
): Record<string, unknown> {
  if (operation === 'stats') {
    const counts = new Map<string, number>()
    let lengthTotal = 0
    let areaTotal = 0
    let textCount = 0
    let blockCount = 0
    const layers = new Set<string>()
    for (const entity of entities) {
      const entityClass = drawingEntityDimension(entity, 'class') ?? 'unknown'
      counts.set(`class:${entityClass}`, (counts.get(`class:${entityClass}`) ?? 0) + 1)
      const layer = drawingEntityDimension(entity, 'layer')
      if (layer !== undefined) {
        layers.add(layer)
        counts.set(`layer:${layer}`, (counts.get(`layer:${layer}`) ?? 0) + 1)
      }
      const block = drawingEntityDimension(entity, 'block')
      if (block !== undefined) {
        blockCount++
        counts.set(`block:${block}`, (counts.get(`block:${block}`) ?? 0) + 1)
      }
      if (entity.text !== null && entity.text !== undefined) textCount++
      const metrics = drawingEntityMetrics(entity)
      lengthTotal += metrics.length
      areaTotal += metrics.area
    }
    const findings = [...counts.entries()]
      .sort((first, second) => second[1] - first[1] || first[0].localeCompare(second[0]))
      .slice(0, DRAWING_STATS_RECORD_LIMIT)
      .map(([key, count]) => {
        const separator = key.indexOf(':')
        return { dimension: key.slice(0, separator), name: key.slice(separator + 1).slice(0, 120), count }
      })
    const summary = `Drawing summary: ${entities.length} entities, ${layers.size} layer(s), ${textCount} text entity(ies).`
    const corpus: Record<string, unknown> = {
      schema: 'iax.model-corpus/1',
      source: { kind: 'tool', id: 'iam_drawing_stats' },
      summary,
      metrics: {
        entities: entities.length,
        layers: layers.size,
        classes: new Set(entities.map(entity => drawingEntityDimension(entity, 'class'))).size,
        text_entities: textCount,
        block_references: blockCount,
        length_total: Math.round(lengthTotal * 1e6) / 1e6,
        area_total: Math.round(areaTotal * 1e6) / 1e6,
      },
      findings,
      context: {
        algorithm: 'iam_drawing_stats',
        parameters: { operation: 'stats' },
        coverage: { entities: entities.length, examined, complete },
        quality: { deterministic: true, method: 'native_entity_scan' },
      },
    }
    if (!complete) {
      corpus.warnings = ['The drawing has more entities than the bounded scan; stats cover the scanned page budget.']
      corpus.truncated = true
    }
    return corpus
  }
  const before = other ?? { entities: [], examined: 0, complete: true }
  const fromMap = new Map<string, { entity: Record<string, unknown>; signature: string }>()
  for (const entity of entities) fromMap.set(drawingEntityKey(entity), { entity, signature: JSON.stringify(entity) })
  const toMap = new Map<string, { entity: Record<string, unknown>; signature: string }>()
  for (const entity of before.entities) toMap.set(drawingEntityKey(entity), { entity, signature: JSON.stringify(entity) })
  let added = 0, removed = 0, changed = 0, unchanged = 0
  const counts = new Map<string, number>()
  const mark = (entityClass: string, change: string) => {
    const key = `${change}:${entityClass}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const [key, current] of toMap) {
    const previous = fromMap.get(key)
    const entityClass = drawingEntityDimension(current.entity, 'class') ?? 'unknown'
    if (previous === undefined) { added++; mark(entityClass, 'added') }
    else if (previous.signature !== current.signature) { changed++; mark(entityClass, 'changed') }
    else unchanged++
  }
  for (const [key, previous] of fromMap) {
    if (toMap.has(key)) continue
    removed++
    mark(drawingEntityDimension(previous.entity, 'class') ?? 'unknown', 'removed')
  }
  const findings = [...counts.entries()]
    .sort((first, second) => second[1] - first[1] || first[0].localeCompare(second[0]))
    .slice(0, DRAWING_STATS_RECORD_LIMIT)
    .map(([key, count]) => {
      const colon = key.indexOf(':')
      return { change: key.slice(0, colon), class: key.slice(colon + 1).slice(0, 120), count }
    })
  const summary = `Drawing diff: ${added} added, ${removed} removed, ${changed} changed, ${unchanged} unchanged.`
  const corpus: Record<string, unknown> = {
    schema: 'iax.model-corpus/1',
    source: { kind: 'tool', id: 'iam_drawing_stats' },
    summary,
    metrics: {
      from_entities: entities.length,
      to_entities: before.entities.length,
      added, removed, changed, unchanged,
    },
    findings,
    context: {
      algorithm: 'iam_drawing_stats',
      parameters: { operation: 'diff' },
      coverage: {
        from_entities: entities.length, to_entities: before.entities.length,
        complete: complete && before.complete,
      },
      quality: { deterministic: true, method: 'native_entity_signature_diff' },
    },
  }
  if (!complete || !before.complete) {
    corpus.warnings = ['One drawing has more entities than the bounded scan; diff covers the scanned pages only.']
    corpus.truncated = true
  }
  return corpus
}

/**
 * Summarize drawing entities or compare two drawings through the native query tool.
 * @param config - Import plugin configuration.
 * @param policyActive - Whether policy path resolution is active.
 * @param resolveFile - Resolve a workspace drawing path for a Session.
 * @returns The registered drawing stats tool definition.
 */
export function createDrawingStatsTool(
  config: ImportPluginConfig, policyActive?: () => boolean,
  resolveFile?: (sessionId: string, path: string) => Promise<string>,
): RawToolDefinition {
  const timeoutMs = (config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000
  return {
    name: 'iam_drawing_stats',
    description: 'Summarize an .iaxp drawing by entity class, layer, block and text and measure line/polyline length and closed area, or diff two drawings by entity handle signature. Returns a bounded corpus; drawing coordinates stay local.',
    parameters: {
      type: 'object', additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['stats', 'diff'] },
        path: { type: 'string', description: 'Drawing path for stats.' },
        from_path: { type: 'string', description: 'First drawing path for diff.' },
        to_path: { type: 'string', description: 'Second drawing path for diff.' },
        workspace: { type: 'string', description: 'Session workspace override.' },
      },
    },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    presentCall: args => ({ card: 'generic', title: `Drawing stats: ${(args as { operation?: string })?.operation ?? ''}` }),
    async execute(rawArguments, executionContext) {
      const args = (rawArguments ?? {}) as Record<string, unknown>
      const operation = requireString(args, 'operation', 'iam_drawing_stats')
      if (operation !== 'stats' && operation !== 'diff')
        throw new Error('iam_drawing_stats: operation must be stats or diff')
      const policy = policyActive?.() === true
      const sessionId = executionContext.agent?.id
      const resolvePath = async (value: string): Promise<string> => {
        if (!policy) return value
        if (resolveFile === undefined || sessionId === undefined)
          throw new Error('Choose a drawing inside the current Session workspace.')
        return resolveFile(sessionId, value)
      }
      if (operation === 'stats') {
        const source = requireString(args, 'path', 'iam_drawing_stats')
        const drawingPath = await resolvePath(source)
        const scanned = await queryDrawingStatsEntities(config, drawingPath, timeoutMs, executionContext.signal)
        return { ok: true, corpus: drawingStatsResult('stats', scanned.entities, scanned.examined, scanned.complete) }
      }
      const fromPath = await resolvePath(requireString(args, 'from_path', 'iam_drawing_stats'))
      const toPath = await resolvePath(requireString(args, 'to_path', 'iam_drawing_stats'))
      const fromScan = await queryDrawingStatsEntities(config, fromPath, timeoutMs, executionContext.signal)
      const toScan = await queryDrawingStatsEntities(config, toPath, timeoutMs, executionContext.signal)
      return { ok: true, corpus: drawingStatsResult('diff', fromScan.entities, fromScan.examined, fromScan.complete, toScan) }
    },
  }
}
