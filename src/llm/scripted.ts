import type { ChatModel, ChatRequest, ChatResponse, ToolCall } from './types.ts'
import { NO_USAGE } from './types.ts'

export type ScriptedReply =
  | string
  | { content?: string; toolCalls?: { name: string; arguments: unknown }[] }
  | ((request: ChatRequest) => ScriptedReply)

/**
 * A chat model that says what the test tells it to. Replies are used in order.
 * Every request it receives is kept in `requests` so a test can check what the
 * model was shown.
 */
export class ScriptedChat implements ChatModel {
  readonly id = 'scripted'
  readonly requests: ChatRequest[] = []
  private readonly replies: ScriptedReply[]
  private counter = 0

  constructor(replies: ScriptedReply[] = []) {
    this.replies = [...replies]
  }

  push(...replies: ScriptedReply[]): void {
    this.replies.push(...replies)
  }

  async complete(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(structuredClone(request))
    let reply = this.replies.shift()
    if (reply === undefined) throw new Error(`ScriptedChat has no reply left for request ${this.requests.length}`)
    while (typeof reply === 'function') reply = reply(request)
    if (typeof reply === 'string') return { content: reply, toolCalls: [], usage: NO_USAGE }

    const toolCalls: ToolCall[] = (reply.toolCalls ?? []).map((call) => ({
      id: `call_${++this.counter}`,
      name: call.name,
      arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
    }))
    return { content: reply.content ?? '', toolCalls, usage: NO_USAGE }
  }
}
