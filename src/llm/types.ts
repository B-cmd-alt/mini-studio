import type { Media } from '../domain/assets.ts'

// The one interface the agent and the planners talk to. A real model and a
// scripted one for tests both implement it.

export type ContentPart = { type: 'text'; text: string } | { type: 'image'; media: Media }

export interface ToolCall {
  id: string
  name: string
  /** The arguments exactly as the model wrote them: a JSON string that still has to be parsed and checked. */
  arguments: string
}

export type Message =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ContentPart[] }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string }

export interface ToolSpec {
  name: string
  description: string
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>
}

export interface ChatRequest {
  messages: Message[]
  tools?: ToolSpec[]
  /** Ask for a JSON object that matches this schema instead of prose. */
  json?: { name: string; schema: Record<string, unknown> }
  maxTokens?: number
}

export interface Usage {
  inputTokens: number
  outputTokens: number
  costUsd: number
}

export interface ChatResponse {
  content: string
  toolCalls: ToolCall[]
  usage: Usage
}

export interface ChatModel {
  readonly id: string
  complete(request: ChatRequest): Promise<ChatResponse>
}

export const NO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 }
