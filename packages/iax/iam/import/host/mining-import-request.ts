import { extname, isAbsolute } from 'node:path'
import type { ImportToolKind } from './native-tool-paths.js'

const formats = ['dimine', 'datamine', 'micromine', 'surpac', 'minesight', '3dmine'] as const
type Format = (typeof formats)[number]

const suffixes: Record<Format, readonly string[]> = {
  dimine: ['.dmb', '.dmf', '.dmg'],
  datamine: ['.dm'],
  micromine: ['.dat', '.str'],
  surpac: ['.dtm', '.str'],
  minesight: ['.msr'],
  '3dmine': ['.3dm', '.3ds', '.blk'],
}

/** One validated request for a native mining importer. */
export interface MiningImportRequest {
  readonly kind: ImportToolKind
  readonly arguments: string[]
  readonly output: string
  readonly overwrite: boolean
}

function invalid(message: string): never {
  throw new Error(`import_mine: ${message}`)
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    invalid(`"${key}" must be a nonempty string`)
  return value
}

function absolute(value: unknown, key: string): string {
  if (typeof value !== 'string' || value.includes('\0') || !isAbsolute(value))
    invalid(`"${key}" must be an absolute path`)
  return value
}

function positive(args: Record<string, unknown>, key: string, maximum: number): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > maximum ||
      (key !== 'metresPerUnit' && !Number.isSafeInteger(value)))
    invalid(`"${key}" must be ${key === 'metresPerUnit' ? 'a finite positive number' : `an integer from 1 to ${maximum}`}`)
  return value
}

function suffix(value: string): string {
  return extname(value).toLowerCase()
}

function sourceFormat(hint: string | undefined, extension: string, directory: boolean): Format {
  if (hint !== undefined && hint !== 'auto') {
    const match = formats.find(value => value === hint)
    if (match === undefined) invalid(`unsupported format "${hint}"`)
    return match
  }
  if (directory) invalid('directory imports require an explicit format')
  if (extension === '.str') invalid('choose "micromine" or "surpac" for a .str file')
  const format = formats.find(value => suffixes[value].includes(extension))
  if (format === undefined) invalid(`unsupported source extension "${extension}"`)
  return format
}

/** Resolve sources, output and native arguments without touching the filesystem.
 * @param args - arguments from the import_mine tool.
 * @returns the native request and final product path.
 */
export function resolveMiningImport(args: Record<string, unknown>): MiningImportRequest {
  const source = absolute(args.source, 'source')
  const mode = stringArg(args, 'sourceMode') ?? 'file'
  if (mode !== 'file' && mode !== 'directory') invalid('"sourceMode" must be "file" or "directory"')
  const directory = mode === 'directory'
  const ext = suffix(source)
  const format = sourceFormat(stringArg(args, 'format'), ext, directory)
  const supplemental = args.additionalSources
  if (supplemental !== undefined && (!Array.isArray(supplemental) || supplemental.length > 255))
    invalid('"additionalSources" must be an array of at most 255 paths')
  const files = [source, ...(supplemental ?? []).map(value => absolute(value, 'additionalSources'))]
  const companionValue = stringArg(args, 'companion')
  const companion = companionValue === undefined ? undefined : absolute(companionValue, 'companion')
  if (directory && (files.length !== 1 || companion !== undefined))
    invalid('directory imports do not take additionalSources or a companion')
  if (directory && (format === 'dimine' || format === 'datamine'))
    invalid(`${format} requires explicit files`)
  if (!directory && files.some(file => !suffixes[format].includes(suffix(file))))
    invalid(`file extension does not match ${format}`)
  if (format === 'dimine' && files.length !== 1) invalid('Dimine imports one file at a time')
  if (format === 'datamine' && (files.length !== 1 || companion === undefined || suffix(companion) !== '.dm'))
    invalid('provide the .dm point table as source and its .dm triangle table as companion')
  if (format === 'micromine' && !directory) {
    const tables = files.filter(file => suffix(file) === '.dat')
    if (tables.length > 1 || (tables.length === 1 && (companion === undefined || suffix(companion) !== '.dat')))
      invalid('provide one .dat point table and its .dat triangle companion, or import their directory')
    if (!tables.length && companion !== undefined) invalid('a MicroMine companion requires a .dat point table')
  }
  if (companion !== undefined && format !== 'datamine' && format !== 'micromine')
    invalid('companion is available for DataMine and MicroMine pairs')

  const part = stringArg(args, 'part')
  if (part !== undefined && part !== 'mining' && part !== 'drawing') invalid('invalid Dimine part')
  if (part !== undefined && format !== 'dimine') invalid('part is a Dimine option')
  const maxCells = positive(args, 'maxCells', 100000000)
  const batchRows = positive(args, 'batchRows', 65536)
  const projectId = stringArg(args, 'projectId')
  const projectName = stringArg(args, 'projectName')
  const metresPerUnit = positive(args, 'metresPerUnit', Number.MAX_VALUE)
  if (projectId !== undefined && projectId.length > 256) invalid('projectId must be at most 256 characters')
  const blockOnly = !directory && format === '3dmine' && files.every(file => suffix(file) === '.blk')
  const acceptsLimits = format === '3dmine' && (directory || files.some(file => suffix(file) === '.blk')) ||
    format === 'dimine' && ext === '.dmb'
  if ((maxCells !== undefined || batchRows !== undefined) && !acceptsLimits)
    invalid('maxCells and batchRows require block-model inputs')
  if (format === 'dimine' && (projectId !== undefined || projectName !== undefined || metresPerUnit !== undefined))
    invalid('project metadata overrides are available for the external mining formats')

  let outputExtension = '.iam'
  if (blockOnly || (format === 'dimine' && ext === '.dmb')) outputExtension = '.iamh'
  if (format === 'dimine' && ext !== '.dmb' && part === 'drawing') outputExtension = '.iaxp'
  const given = stringArg(args, 'out')
  if (given === undefined && (directory || files.length > 1)) invalid('out is required for directory and multi-file imports')
  const stem = ext === '.dmg' ? source : source.slice(0, source.length - ext.length)
  const output = given === undefined ? stem + outputExtension : absolute(given, 'out')
  if (suffix(output) !== outputExtension && !(blockOnly && suffix(output) === '.iam') &&
      !(directory && format === '3dmine' && suffix(output) === '.iamh'))
    invalid(`out must end in ${blockOnly ? '.iam or .iamh' : outputExtension}`)
  const overwrite = args.overwrite
  if (overwrite !== undefined && typeof overwrite !== 'boolean') invalid('"overwrite" must be a boolean')

  const argv: string[] = []
  if (format !== 'dimine') argv.push('--format', format)
  if (directory) argv.push('--directory', source)
  else for (const file of files) argv.push('--import', file)
  argv.push('--out', output)
  if (part !== undefined) argv.push('--part', part)
  if (companion !== undefined) argv.push('--companion', companion)
  if (projectId !== undefined) argv.push('--project-id', projectId)
  if (projectName !== undefined) argv.push('--project-name', projectName)
  if (metresPerUnit !== undefined) argv.push('--metres-per-unit', String(metresPerUnit))
  if (maxCells !== undefined) argv.push('--max-cells', String(maxCells))
  if (batchRows !== undefined) argv.push('--batch-rows', String(batchRows))
  return { kind: format === 'dimine' ? 'mine' : 'externalMine', arguments: argv, output,
    overwrite: overwrite ?? (format === 'dimine') }
}
