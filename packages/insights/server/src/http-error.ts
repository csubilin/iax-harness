/**
 * HTTP failures raised by the platform insights server.
 * @module @deepseek-ai/dsh-platform-insights/src/http-error
 */

/** One HTTP failure with a status. */
export class HttpError extends /* plain-error: coded HTTP failure; status and message are the contract. */ Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}
