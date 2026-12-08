// The web app's client for the studio API. The response types are imported
// from the server code as types only, so the two cannot drift and nothing
// from the server ends up in the browser bundle.

import type { PendingApproval } from '../../src/agent/state.ts'
import type { TurnResult } from '../../src/agent/session.ts'
import type { ChatLine } from '../../src/api/server.ts'
import type { SpanNotice } from '../../src/obs/trace.ts'
import type { FilmView } from '../../src/views.ts'
import type { RenderEvent } from '../../src/workflows/film.ts'

export type { ChatLine, FilmView, PendingApproval, RenderEvent, SpanNotice, TurnResult }

export const API = process.env.NEXT_PUBLIC_STUDIO_API ?? 'http://127.0.0.1:4000'

export interface Account {
  balance: number
  vendor: 'mock' | 'openrouter'
  planner: string
  models: { imageModel: string; videoModel: string }
}

export interface ChatView {
  runId: string
  status: string
  projectId: string | null
  mode: 'guide' | 'auto'
  pending: PendingApproval | null
  messages: ChatLine[]
}

export interface Trace {
  summary: { llmCalls: number; toolCalls: number; errors: number; inputTokens: number; outputTokens: number; costUsd: number; durationMs: number }
  text: string
}

/** What a turn sends while it runs. */
export type TurnEvent =
  | { event: 'span'; data: SpanNotice }
  | { event: 'render'; data: RenderEvent }
  | { event: 'done'; data: TurnResult }
  | { event: 'error'; data: { code: string; message: string } }

export class ApiError extends Error {}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(API + path, { ...init, headers: { 'Content-Type': 'application/json' } })
  } catch {
    throw new ApiError(`The studio API at ${API} is not reachable. Start it with: npm run studio -- serve`)
  }
  const body = (await res.json()) as T & { error?: { message: string } }
  if (!res.ok) throw new ApiError(body.error?.message ?? `Request failed with ${res.status}`)
  return body
}

export const assetUrl = (assetId: string | null): string | null => (assetId ? `${API}/api/assets/${assetId}` : null)

export const getAccount = (): Promise<Account> => request('/api/account')
export const getFilm = (id: string): Promise<FilmView> => request(`/api/films/${id}`)
export const getChat = (runId: string): Promise<ChatView> => request(`/api/chats/${runId}`)
export const getTrace = (runId: string): Promise<Trace> => request(`/api/chats/${runId}/trace`)
export const startChat = (options: { mode: 'guide' | 'auto'; autoApproveCredits: number }): Promise<ChatView> =>
  request('/api/chats', { method: 'POST', body: JSON.stringify(options) })

/**
 * Runs an agent turn. The server answers with server-sent events; each one is
 * handed to `onEvent` as it arrives. Resolves when the stream ends.
 */
export async function runTurn(
  runId: string,
  action: { kind: 'message'; text: string } | { kind: 'approve' } | { kind: 'decline' },
  onEvent: (event: TurnEvent) => void,
): Promise<void> {
  const path = action.kind === 'message' ? 'messages' : action.kind
  const res = await fetch(`${API}/api/chats/${runId}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(action.kind === 'message' ? { text: action.text } : {}),
  })
  if (!res.ok || !res.body) {
    const body = (await res.json().catch(() => null)) as { error?: { message: string } } | null
    throw new ApiError(body?.error?.message ?? `Request failed with ${res.status}`)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    // Events are separated by a blank line. Keep the unfinished tail for the next chunk.
    const blocks = buffer.split('\n\n')
    buffer = blocks.pop() ?? ''
    for (const block of blocks) {
      const event = /^event: (.*)$/m.exec(block)?.[1]
      const data = /^data: (.*)$/m.exec(block)?.[1]
      if (event && data) onEvent({ event, data: JSON.parse(data) } as TurnEvent)
    }
  }
}
