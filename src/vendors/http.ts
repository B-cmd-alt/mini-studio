import { errorMessage } from '../util/errors.ts'

/** Thrown when the vendor could not be reached or asked us to slow down. Safe to try again later. */
export class TransientError extends Error {
  /** The HTTP status when the vendor did answer (429). Null when no answer came, so it is unknown whether the request was taken. */
  readonly status: number | null

  constructor(message: string, status: number | null = null) {
    super(message)
    this.name = 'TransientError'
    this.status = status
  }
}

export interface HttpResult {
  status: number
  ok: boolean
  body: unknown
}

export type Fetch = typeof fetch

/** JSON over HTTP. Network failures and 429 become TransientError; every other status is returned. */
export async function requestJson(
  fetchImpl: Fetch,
  url: string,
  init: { method: 'GET' | 'POST'; apiKey: string; body?: unknown; timeoutMs?: number },
): Promise<HttpResult> {
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: init.method,
      headers: { Authorization: `Bearer ${init.apiKey}`, 'Content-Type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init.timeoutMs ?? 180_000),
    })
  } catch (err) {
    throw new TransientError(`${init.method} ${url} did not complete: ${errorMessage(err)}`)
  }
  if (response.status === 429) throw new TransientError(`${init.method} ${url} was rate limited (429)`, 429)
  const text = await response.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {
    // Not JSON. Keep the text so the error message still says something.
  }
  return { status: response.status, ok: response.ok, body }
}

/** Pulls a readable message out of an error body shaped like {"error": {"message": ...}}. */
export function vendorMessage(result: HttpResult): string {
  const body = result.body as { error?: { message?: unknown } | string } | string | null
  if (body && typeof body === 'object') {
    if (typeof body.error === 'string') return `${result.status}: ${body.error}`
    if (body.error && typeof body.error.message === 'string') return `${result.status}: ${body.error.message}`
  }
  return `${result.status}: ${typeof body === 'string' ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300)}`
}

export function dataUrl(media: { bytes: Uint8Array; mime: string }): string {
  return `data:${media.mime};base64,${Buffer.from(media.bytes).toString('base64')}`
}
