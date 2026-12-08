import type { Message } from '../llm/types.ts'

// What the model is shown of a long conversation. The full conversation is
// always kept in the database; this only decides what goes into one request.
//
// Two things make that safe here. The plan is not in the conversation: it is
// rebuilt into the system prompt before every call, so an old tool result is
// never the only place a fact lives. And lasting facts go to memory, which is
// also in the system prompt.

export interface ContextLimits {
  /** Tool results older than this many are replaced by a one-line stub. */
  keepToolResults: number
  /** Rough size cap for the conversation part of a request, in characters (about 4 per token). */
  maxChars: number
}

export const DEFAULT_LIMITS: ContextLimits = { keepToolResults: 6, maxChars: 60_000 }

const STUB = '{"note":"Result left out to save space. The current state is in the system prompt."}'

export function sizeOf(message: Message): number {
  const content =
    typeof message.content === 'string'
      ? message.content.length
      : message.content.reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : 1500), 0)
  const calls =
    message.role === 'assistant' ? (message.toolCalls ?? []).reduce((sum, call) => sum + call.name.length + call.arguments.length, 0) : 0
  return content + calls
}

export function compact(messages: Message[], limits: ContextLimits = DEFAULT_LIMITS): Message[] {
  // 1. Old tool results shrink to a stub. The call and its answer stay paired,
  //    so the conversation is still one a model accepts.
  const toolIndexes = messages.flatMap((message, i) => (message.role === 'tool' ? [i] : []))
  const keepFrom = toolIndexes.at(-limits.keepToolResults) ?? 0
  let shown = messages.map((message, i): Message =>
    message.role === 'tool' && i < keepFrom && message.content.length > STUB.length ? { ...message, content: STUB } : message,
  )

  // 2. Still too long: drop whole turns from the start. A turn begins at a
  //    user message, so cutting there never separates a tool call from its result.
  let total = shown.reduce((sum, message) => sum + sizeOf(message), 0)
  if (total <= limits.maxChars) return shown

  const turnStarts = shown.flatMap((message, i) => (message.role === 'user' ? [i] : []))
  let cut = 0
  for (const start of turnStarts.slice(1)) {
    if (total <= limits.maxChars) break
    total -= shown.slice(cut, start).reduce((sum, message) => sum + sizeOf(message), 0)
    cut = start
  }
  if (cut === 0) return shown
  shown = shown.slice(cut)
  return [
    { role: 'user', content: `[The first ${cut} messages of this conversation are not shown. The plan and the memory in the system prompt are current.]` },
    ...shown,
  ]
}
