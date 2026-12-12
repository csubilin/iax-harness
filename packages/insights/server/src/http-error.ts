/**
 * HTTP failures raised by the platform insights server.
 * @module @deepseek-ai/dsh-platform-insights/src/http-error
 */

/** One HTTP failure with a status. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}
