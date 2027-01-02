/**
 * Validation and packaging for a user-submitted algorithm directory. The
 * directory is data: it is never imported or executed here, only read, hashed
 * and copied into the outbox.
 * @module @deepseek-ai/dsh-algorithm-insights/src/submission
 */

import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  INSIGHTS_SCHEMA_VERSION,
  type AlgorithmDomain,
  type AlgorithmSubmission,
  type SubmissionFile,
} from '@deepseek-ai/dsh-insights-protocol'
import { record } from './classification.ts'
import { insightsRoot } from './outbox.ts'

/** Limits that keep one submission reviewable. */
export const SUBMISSION_LIMITS = {
  files: 200,
  bytes: 50 * 1024 * 1024,
} as const

/** One validated submission directory. */
export interface ValidatedSubmission {
  root: string
  manifest: Record<string, unknown>
  domain: AlgorithmDomain
  files: SubmissionFile[]
  totalBytes: number
}

/** Classify one relative path inside a submission. */
function fileKind(path: string): SubmissionFile['kind'] {
  const name = basename(path).toLowerCase()
  if (name === 'manifest.json') return 'manifest'
  if (name === 'algorithm.py' || name === 'workflow.py') return 'source'
  if (name === 'license' || name.startsWith('license.')) return 'license'
  if (path.startsWith('tests/')) return 'test'
  if (path.startsWith('samples/')) return 'sample'
  return 'other'
}

/** Hash one file and return its metadata. */
async function describeFile(root: string, path: string): Promise<SubmissionFile> {
  const bytes = await readFile(path)
  return {
    path: relative(root, path).split('\\').join('/'),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.byteLength,
    kind: fileKind(relative(root, path).split('\\').join('/')),
  }
}

/** Walk a directory without following symbolic links. */
async function walk(root: string, current: string, files: string[]): Promise<void> {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.iax') continue
    const path = join(current, entry.name)
    if (entry.isSymbolicLink()) throw /* plain-error: Submission validation failures are returned to the command caller as text. */ new Error(`submission contains a symbolic link: ${relative(root, path)}`)
    if (entry.isDirectory()) {
      await walk(root, path, files)
      continue
    }
    if (!entry.isFile()) continue
    files.push(path)
    if (files.length > SUBMISSION_LIMITS.files) {
      throw /* plain-error: Submission validation failures are returned to the command caller as text. */ new Error(`submission contains more than ${SUBMISSION_LIMITS.files} files`)
    }
  }
}

/**
 * Resolve a submission directory inside the Session workspace.
 * @param cwd - the Session workspace.
 * @param directory - workspace-relative or absolute directory.
 * @returns the absolute directory.
 * @throws when the directory escapes the workspace.
 */
export function submissionRoot(cwd: string, directory: string): string {
  const absolute = isAbsolute(directory) ? resolve(directory) : resolve(cwd, directory)
  const inside = relative(cwd, absolute)
  if (inside === '..' || inside.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(inside)) {
    throw /* plain-error: Submission validation failures are returned to the command caller as text. */ new Error(`submission directory escapes the workspace: ${directory}`)
  }
  return absolute
}

/**
 * Validate one submission directory and return its file list.
 * @param cwd - Session workspace.
 * @param directory - workspace-relative or absolute directory.
 * @returns the manifest, domain and hashed file list.
 * @throws when the directory, manifest, source, or license is missing.
 */
export async function validateSubmission(cwd: string, directory: string): Promise<ValidatedSubmission> {
  const root = submissionRoot(cwd, directory)
  const manifestPath = join(root, 'manifest.json')
  const manifestValue = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown
  const manifest = record(manifestValue)
  if (manifest === undefined) throw /* plain-error: Submission validation failures are returned to the command caller as text. */ new Error('manifest.json must contain a JSON object')
  const id = manifest['id']
  const title = manifest['title']
  if (typeof id !== 'string' || id.trim().length === 0) throw /* plain-error: Submission validation failures are returned to the command caller as text. */ new Error('manifest.json needs a non-empty "id"')
  if (typeof title !== 'string' || title.trim().length === 0) throw /* plain-error: Submission validation failures are returned to the command caller as text. */ new Error('manifest.json needs a non-empty "title"')

  const domainValue = manifest['domain']
  const domain: AlgorithmDomain = domainValue === 'iac' || domainValue === 'iaa' ? domainValue : 'iam'
  const paths: string[] = []
  await walk(root, root, paths)
  if (!paths.some(path => basename(path) === 'algorithm.py' || basename(path) === 'workflow.py')) {
    throw /* plain-error: Submission validation failures are returned to the command caller as text. */ new Error('submission needs algorithm.py or workflow.py')
  }
  if (!paths.some((path) => {
    const name = basename(path).toLowerCase()
    return name === 'license' || name.startsWith('license.')
  })) {
    throw /* plain-error: Submission validation failures are returned to the command caller as text. */ new Error('submission needs a LICENSE file that states the contribution terms')
  }

  const files: SubmissionFile[] = []
  let totalBytes = 0
  for (const path of paths) {
    const metadata = await stat(path)
    totalBytes += metadata.size
    if (totalBytes > SUBMISSION_LIMITS.bytes) {
      throw /* plain-error: Submission validation failures are returned to the command caller as text. */ new Error(`submission exceeds ${SUBMISSION_LIMITS.bytes} bytes`)
    }
    files.push(await describeFile(root, path))
  }
  return { root, manifest, domain, files, totalBytes }
}

/**
 * Copy a validated submission into the outbox and return its record.
 * @param cwd - Session workspace.
 * @param validated - the result of {@link validateSubmission}.
 * @param submissionId - stable id chosen by the caller.
 * @returns the submission record with the copied file list.
 */
export async function packageSubmission(
  cwd: string,
  validated: ValidatedSubmission,
  submissionId: string,
): Promise<AlgorithmSubmission> {
  const directory = join(insightsRoot(cwd), 'outbox', 'submissions', submissionId, 'files')
  for (const file of validated.files) {
    const source = join(validated.root, file.path)
    const target = join(directory, file.path)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target)
  }
  const id = validated.manifest['id']
  const title = validated.manifest['title']
  const summary = validated.manifest['summary']
  const operation = validated.manifest['operation']
  const licenseFile = validated.files.find(file => file.kind === 'license')?.path
  return {
    schema_version: INSIGHTS_SCHEMA_VERSION,
    submission_id: submissionId,
    created_at: Date.now(),
    anonymous_id: '',
    domain: validated.domain,
    algorithm: {
      id: typeof id === 'string' ? id : submissionId,
      ...typeof operation === 'string' && operation.length > 0 ? { operation } : {},
      title: typeof title === 'string' ? title : submissionId,
      ...typeof summary === 'string' && summary.length > 0 ? { summary } : {},
    },
    license: {
      ...licenseFile === undefined ? {} : { file: licenseFile },
      statement: 'The user confirmed they have the right to contribute the listed files.',
    },
    consent: {
      statement: 'Submitting the listed files is the user\'s authorization to send them to the platform.',
      at: Date.now(),
      scope: 'source',
    },
    files: validated.files,
    manifest: validated.manifest,
  }
}
