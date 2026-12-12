/**
 * Request-value narrowing shared by the platform insights routes and ingest.
 * @module @deepseek-ai/dsh-platform-insights/src/validation
 */

import { HttpError } from './http-error.ts'

/**
 * Keep only a plain JSON object.
 * @param value - the value to narrow.
 * @returns the object, or undefined for any other JSON value.
 */
export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * A required string field.
 * @param value - the candidate field.
 * @param field - the request field name used in the error.
 * @returns the non-empty string.
 */
export function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HttpError(400, `${field} must be a non-empty string`)
  }
  return value
}

/**
 * A required domain.
 * @param value - the candidate field.
 * @returns the domain id.
 */
export function requiredDomain(value: unknown): 'iam' | 'iac' | 'iaa' {
  if (value === 'iam' || value === 'iac' || value === 'iaa') return value
  throw new HttpError(400, 'domain must be iam, iac or iaa')
}

/**
 * A required non-negative number.
 * @param value - the candidate field.
 * @param field - the request field name used in the error.
 * @returns the finite non-negative number.
 */
export function requiredNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new HttpError(400, `${field} must be a non-negative number`)
  }
  return value
}

/**
 * An id safe to use as one filesystem segment.
 * @param value - the candidate field.
 * @param field - the request field name used in the error.
 * @returns the validated id.
 */
export function requiredId(value: unknown, field: string): string {
  const id = requiredString(value, field)
  if (!/^[A-Za-z0-9_-]{1,80}$/u.test(id)) throw new HttpError(400, `${field} must match [A-Za-z0-9_-]{1,80}`)
  return id
}

/**
 * A lowercase or uppercase SHA-256 digest.
 * @param value - the candidate field.
 * @param field - the request field name used in the error.
 * @returns the lowercase digest.
 */
export function requiredSha(value: unknown, field: string): string {
  const sha = requiredString(value, field)
  if (!/^[0-9a-f]{64}$/iu.test(sha)) throw new HttpError(400, `${field} must be a SHA-256 digest`)
  return sha.toLowerCase()
}

/**
 * A relative path that cannot escape its owning directory.
 * @param value - the candidate field.
 * @param field - the request field name used in the error.
 * @returns the normalized relative path.
 */
export function safeRelativePath(value: unknown, field: string): string {
  const text = requiredString(value, field).replaceAll('\\', '/')
  if (text.startsWith('/') || text.split('/').includes('..') || text.includes('\0')) {
    throw new HttpError(400, `${field} must be a safe relative path`)
  }
  return text
}

/**
 * A filename without directory separators.
 * @param value - the candidate field.
 * @param field - the request field name used in the error.
 * @returns the validated filename.
 */
export function safeFileName(value: unknown, field: string): string {
  const name = requiredString(value, field)
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new HttpError(400, `${field} must be a filename, not a path`)
  }
  return name
}
