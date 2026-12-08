import { StudioError } from '../util/errors.ts'
import { dataUrl, requestJson, vendorMessage } from '../vendors/http.ts'
import type { Fetch } from '../vendors/http.ts'
import type { ChatModel, ChatRequest, ChatResponse, Message } from './types.ts'

interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface WireResponse {
  choices?: { message?: { content?: string | null; tool_calls?: WireToolCall[] } }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number }
}

/** A chat model behind OpenRouter's OpenAI-style /chat/completions. */
export class OpenRouterChat implements ChatModel {
  readonly id: string
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly fetchImpl: Fetch

  constructor(options: { model: string; apiKey: string; baseUrl?: string; fetch?: Fetch }) {
    this.id = options.model
    this.apiKey = options.apiKey
    this.baseUrl = options.baseUrl ?? 'https://openrouter.ai/api/v1'
    this.fetchImpl = options.fetch ?? fetch
  }

  async complete(request: ChatRequest): Promise<ChatResponse> {
    const result = await requestJson(this.fetchImpl, `${this.baseUrl}/chat/completions`, {
      method: 'POST',
      apiKey: this.apiKey,
      body: {
        model: this.id,
        messages: request.messages.map(toWire),
        max_tokens: request.maxTokens ?? 4000,
        tools: request.tools?.map((tool) => ({ type: 'function', function: tool })),
        response_format: request.json
          ? { type: 'json_schema', json_schema: { name: request.json.name, strict: true, schema: request.json.schema } }
          : undefined,
      },
    })
    if (!result.ok) throw new StudioError('vendor_error', `Chat model ${this.id} failed: ${vendorMessage(result)}`)

    const body = result.body as WireResponse
    const message = body.choices?.[0]?.message
    if (!message) throw new StudioError('vendor_error', `Chat model ${this.id} returned no message`)
    return {
      content: message.content ?? '',
      toolCalls: (message.tool_calls ?? []).map((call) => ({
        id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      })),
      usage: {
        inputTokens: body.usage?.prompt_tokens ?? 0,
        outputTokens: body.usage?.completion_tokens ?? 0,
        costUsd: body.usage?.cost ?? 0,
      },
    }
  }
}

function toWire(message: Message): Record<string, unknown> {
  switch (message.role) {
    case 'system':
      return { role: 'system', content: message.content }
    case 'user':
      if (typeof message.content === 'string') return { role: 'user', content: message.content }
      return {
        role: 'user',
        content: message.content.map((part) =>
          part.type === 'text'
            ? { type: 'text', text: part.text }
            : { type: 'image_url', image_url: { url: dataUrl(part.media) } },
        ),
      }
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content,
        tool_calls: message.toolCalls?.length
          ? message.toolCalls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            }))
          : undefined,
      }
    case 'tool':
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content }
  }
}
