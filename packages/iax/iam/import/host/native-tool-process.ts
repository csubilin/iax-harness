import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

/**
 * How much of the child's output is kept, PER STREAM, when it is a LOG.
 *
 * The bound the windowed host uses, for the same reason: on an import the reader
 * is a vendor binary and its output is not this process's to trust with the heap.
 * It is per stream here rather than across both because the two carry different
 * things -- stdout is the reader's progress chatter, stderr is the tool's
 * diagnosis -- and a shared budget would let a verbose reader crowd out the
 * sentence saying why the import failed.
 */
const DEFAULT_STREAM_CAPTURE_LIMIT_BYTES = 65536

/**
 * The bound when stdout is not a log but THE PAYLOAD.
 *
 * `--describe` prints the platform's own projection and nothing else, so
 * truncating it does not shorten a log -- it corrupts a document. Measured: a
 * 5,725-entity drawing projects to 700 KB, eleven times the log bound, and the
 * first version of this file capped it there and then reported that the tool
 * "expected strict JSON and got something else", which was true and blamed the
 * wrong program.
 *
 * Generous rather than absent, because the size is still the child's to choose:
 * a caller that exceeds this is told so by name (see `describe_drawing`) rather
 * than handed a parse error.
 */
export const MAX_DRAWING_JSON_BYTES = 64 * 1024 * 1024

/**
 * The prefixes whose keys are class names and so cannot be enumerated.
 *
 * `dropped.` is what the writer reported dropping inline; `lost.` is the model
 * space counted at both ends of the round trip. They are different numbers and
 * both are kept: the second is the one that reconciles `source` and `reload`,
 * and an object the writer never reported is exactly what it exists to catch.
 */
const CONVERSION_REPORT_CLASS_KEY_PREFIXES = ['dropped.', 'lost.'] as const

export interface NativeToolProcessOptions {
  /** Absolute path to the native executable. */
  executablePath: string
  /** Everything after the program name, in the tool's own words. */
  commandArguments: readonly string[]
  /** Final product path. The child writes its product and report to a private staging directory. */
  conversionOutputPath?: string
  /** Whether a complete conversion can replace an existing product. */
  overwrite?: boolean
  timeoutMs: number
  abortSignal?: AbortSignal
  /** Per-stream capture bound. Defaults to the log bound. */
  streamCaptureLimitBytes?: number
}

export interface NativeToolProcessOutcome {
  /** The tool's exit code was 0. */
  ok: boolean
  exitCode: number | null
  /** A signal name when the child was killed, `null` when it exited on its own. */
  signal: string | null
  timedOut: boolean
  /** The parsed `.report`, or undefined when the run wrote none (a failed run). */
  conversionReport: Record<string, unknown> | undefined
  stdout: string
  stderr: string
  outputTruncated: boolean
}

/** One pull from a captured stream, in the shape a job output source returns. */
export interface CapturedStreamRead {
  text: string
  nextOffset: number
  lossy: boolean
}

/** A child that is running now, and the two things a caller needs to hold it. */
export interface RunningNativeToolProcess {
  /** Settles when the child has exited, the report has been read, and cleanup is done. */
  readonly completion: Promise<NativeToolProcessOutcome>
  /** The captured stdout from a byte offset; the job output ring's read. */
  readStdout(byteOffset: number): CapturedStreamRead
  /** The captured stderr from a byte offset. */
  readStderr(byteOffset: number): CapturedStreamRead
  /** Kill the child. Idempotent, and safe after it has already exited. */
  cancel(): void
}

/**
 * One stream's bytes, addressable by offset.
 *
 * Bytes and not a string, because the ring's contract is a byte offset: a
 * reader that resumed at a character index would re-read or skip a multi-byte
 * character every time the child's output split one across two chunks.
 *
 * The concat is per read rather than maintained, which is quadratic in the
 * number of reads -- acceptable only because the buffer is capped at 64 KB by
 * default. A far larger cap would want a rope or a rolling window.
 */
class CapturedProcessStream {
  private readonly chunks: Buffer[] = []
  private capturedByteCount = 0
  private truncated = false

  constructor(private readonly captureLimitBytes: number) {}

  append(chunk: Buffer): void {
    if (this.capturedByteCount >= this.captureLimitBytes) {
      this.truncated = true
      return
    }
    const remainingCapacity = this.captureLimitBytes - this.capturedByteCount
    const capturedChunk = chunk.length > remainingCapacity ? chunk.subarray(0, remainingCapacity) : chunk
    if (capturedChunk.length < chunk.length) this.truncated = true
    this.chunks.push(capturedChunk)
    this.capturedByteCount += capturedChunk.length
  }

  readFromByteOffset(byteOffset: number): CapturedStreamRead {
    // A truncated stream is lossy from the reader's point of view even at the
    // end, because the bytes that were dropped are gone from the middle of what
    // it is accumulating.
    if (byteOffset >= this.capturedByteCount)
      return { text: '', nextOffset: this.capturedByteCount, lossy: this.truncated }
    const text = Buffer.concat(this.chunks).subarray(byteOffset).toString('utf8')
    return { text, nextOffset: this.capturedByteCount, lossy: false }
  }

  decodeText(): string {
    return Buffer.concat(this.chunks).toString('utf8')
  }

  get wasTruncated(): boolean {
    return this.truncated
  }
}

/**
 * The `.report` as one object, with `dropped.<class>` folded into a nested map.
 *
 * Numeric values become numbers so that a caller does not have to know which
 * keys are counts, and the dropped set stays open: the class names are the
 * writer's own dropped-object messages, so there is no fixed list to validate
 * against (see Drawing/Tools/Common/DrawingToolCommon.cpp's DropReport).
 */
export function parseConversionReport(reportText: string): Record<string, unknown> {
  const report = new Map<string, unknown>()
  const countsByCategoryAndClass = { dropped: new Map<string, number>(), lost: new Map<string, number>() }
  for (const reportLine of reportText.split(/\r?\n/u)) {
    const equalsOffset = reportLine.indexOf('=')
    if (equalsOffset <= 0) continue
    const key = reportLine.slice(0, equalsOffset)
    const rawValue = reportLine.slice(equalsOffset + 1)
    const numeric = /^-?\d+$/.test(rawValue) ? Number(rawValue) : NaN
    const value = Number.isSafeInteger(numeric) ? numeric : rawValue
    const prefix = CONVERSION_REPORT_CLASS_KEY_PREFIXES.find(candidate => key.startsWith(candidate))
    if (prefix !== undefined) {
      if (typeof value === 'number') {
        const group = prefix === 'dropped.' ? countsByCategoryAndClass.dropped : countsByCategoryAndClass.lost
        group.set(key.slice(prefix.length), value)
      }
      continue
    }
    report.set(key, value)
  }
  for (const [group, counts] of Object.entries(countsByCategoryAndClass)) {
    if (counts.size > 0) report.set(group, Object.fromEntries(counts))
  }
  return Object.fromEntries(report)
}

/**
 * The report lives inside the conversion's private staging directory.
 */
function readConversionReport(reportPath: string): Record<string, unknown> | undefined {
  if (!existsSync(reportPath)) return undefined
  if (statSync(reportPath).size > 1024 * 1024) throw new Error('The conversion report exceeds 1 MiB.')
  return parseConversionReport(readFileSync(reportPath, 'utf8'))
}

interface Staging {
  directory: string
  target: string
  product: string
  argv: string[]
}

function stageConversion(options: NativeToolProcessOptions): Staging | undefined {
  if (options.conversionOutputPath === undefined) return undefined
  const target = resolve(options.conversionOutputPath)
  if (options.overwrite === false && existsSync(target))
    throw new Error(`Output already exists: ${target}. Set overwrite to replace it.`)
  const outputIndex = options.commandArguments.findIndex((argument, index) =>
    argument === '--out' && options.commandArguments[index + 1] === options.conversionOutputPath)
  if (outputIndex < 0) throw new Error('Conversion arguments do not name the requested output.')
  const directory = mkdtempSync(join(dirname(target), '.iax-convert-'))
  const product = join(directory, basename(target))
  const argv = [...options.commandArguments]
  argv[outputIndex + 1] = product
  return { directory, target, product, argv }
}

function removeStage(stage: Staging | undefined): void {
  if (stage !== undefined)
    rmSync(stage.directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
}

/**
 * Publish the product's companion files beside it.
 *
 * A PDF import writes raster image and gradient sidecars next to the .iaxp
 * (AcDbRasterImage refers to them, and the host resolves a moved product by
 * basename in its directory). The child wrote them in the staging directory, so
 * they must leave the stage with the product; otherwise removeStage() deletes
 * them and the drawing keeps a dangling image reference. The .report stays
 * behind because it has already been read.
 */
function publishStageCompanions(stage: Staging): void {
  const productName = basename(stage.product)
  const reportName = `${productName}.report`
  const targetDirectory = dirname(stage.target)
  for (const name of readdirSync(stage.directory)) {
    if (name === productName || name === reportName) continue
    const source = join(stage.directory, name)
    if (!statSync(source).isFile()) continue
    const destination = join(targetDirectory, name)
    if (existsSync(destination)) rmSync(destination, { force: true })
    renameSync(source, destination)
  }
}

export function startNativeToolProcess(options: NativeToolProcessOptions): RunningNativeToolProcess {
  options.abortSignal?.throwIfAborted()
  const stage = stageConversion(options)

  const captureLimitBytes = options.streamCaptureLimitBytes ?? DEFAULT_STREAM_CAPTURE_LIMIT_BYTES
  const capturedStdout = new CapturedProcessStream(captureLimitBytes)
  const capturedStderr = new CapturedProcessStream(captureLimitBytes)
  let timedOut = false
  let cancelled = false

  let child: ChildProcess
  try {
    child = spawn(options.executablePath, stage?.argv ?? [...options.commandArguments], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
  } catch (error) {
    removeStage(stage)
    throw error
  }

  child.stdout?.on('data', (chunk: Buffer) => capturedStdout.append(chunk))
  child.stderr?.on('data', (chunk: Buffer) => capturedStderr.append(chunk))

  /** SIGKILL and not SIGTERM, matching the windowed host: the failure this
   * bounds is a hang in a binary nobody in this tree can fix, and a process
   * that ignores SIGTERM is exactly the shape of that failure. */
  const killChild = (): void => {
    child.kill('SIGKILL')
  }

  const timeoutTimer = setTimeout(() => {
    timedOut = true
    killChild()
  }, options.timeoutMs)

  const onAbort = (): void => killChild()
  options.abortSignal?.addEventListener('abort', onAbort, { once: true })
  if (options.abortSignal?.aborted === true) onAbort()

  const completion = new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => {
    // `close` and not `exit`: it fires after the stdio streams have ended, so
    // the last thing the child printed is in the buffers above rather than in
    // flight -- which matters twice over in the background case, where the ring
    // drains once more before the job settles.
    child.on('close', (exitCode, signal) => resolve({ exitCode, signal }))
    // A spawn that never happened -- the file was removed between the lookup and
    // here -- is not a failed import. There is no child to have exited, so no
    // exit code can describe it; it is thrown instead.
    child.on('error', reject)
  })
    .then((childExit): NativeToolProcessOutcome => {
      options.abortSignal?.throwIfAborted()
      const ok = childExit.exitCode === 0 && !timedOut && !cancelled
      const conversionReport = stage === undefined ? undefined : readConversionReport(`${stage.product}.report`)
      if (ok && stage !== undefined) {
        if (!existsSync(stage.product) || !statSync(stage.product).isFile())
          throw new Error(`The importer exited successfully without writing ${stage.target}.`)
        if (options.overwrite === false) {
          try {
            linkSync(stage.product, stage.target)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST')
              throw new Error(`Output already exists: ${stage.target}. Set overwrite to replace it.`, { cause: error })
            throw error
          }
        } else renameSync(stage.product, stage.target)
        publishStageCompanions(stage)
      }
      return {
        ok,
        exitCode: childExit.exitCode,
        signal: childExit.signal,
        timedOut,
        conversionReport,
        stdout: capturedStdout.decodeText(),
        stderr: capturedStderr.decodeText(),
        outputTruncated: capturedStdout.wasTruncated || capturedStderr.wasTruncated,
      }
    })
    .finally(() => {
      clearTimeout(timeoutTimer)
      options.abortSignal?.removeEventListener('abort', onAbort)
      removeStage(stage)
    })

  return {
    completion,
    readStdout: byteOffset => capturedStdout.readFromByteOffset(byteOffset),
    readStderr: byteOffset => capturedStderr.readFromByteOffset(byteOffset),
    cancel() {
      cancelled = true
      killChild()
    },
  }
}

export async function runNativeToolProcess(options: NativeToolProcessOptions): Promise<NativeToolProcessOutcome> {
  return startNativeToolProcess(options).completion
}
