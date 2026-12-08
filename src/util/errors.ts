// One error type for everything the caller can act on. The code is what the
// CLI, the MCP server and the agent's tools switch on; the message is for people.

export type ErrorCode =
  | 'not_found'
  | 'unknown_model'
  | 'invalid_params'
  | 'insufficient_credits'
  | 'over_budget'
  | 'invalid_transition'
  | 'vendor_error'
  | 'timeout'
  | 'not_approved'
  | 'config'

export class StudioError extends Error {
  readonly code: ErrorCode
  readonly details: readonly string[]

  constructor(code: ErrorCode, message: string, details: readonly string[] = []) {
    super(message)
    this.name = 'StudioError'
    this.code = code
    this.details = details
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
