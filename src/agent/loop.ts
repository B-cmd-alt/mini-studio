import type { ChatModel, Message, ToolCall, Usage } from '../llm/types.ts'
import { NO_TRACE } from '../obs/trace.ts'
import type { Tracer } from '../obs/trace.ts'
import type { Toolbox, ToolOutcome } from './tools.ts'

export type StopReason =
  /** The model answered without asking for a tool. */
  | 'answered'
  /** A tool needs the user (an approval). The conversation is in a valid state to continue later. */
  | 'paused'
  /** The step limit was reached. */
  | 'max_steps'

export interface AgentOptions {
  chat: ChatModel
  toolbox: Toolbox
  /** Built again before every model call, so the prompt shows the state as it is now. */
  system: () => string
  /** The conversation so far. New messages are appended to this array. */
  messages: Message[]
  /** What the model is shown of the conversation. Defaults to all of it. */
  view?: (messages: Message[]) => Message[]
  maxSteps?: number
  tracer?: Tracer
  /** Called after each step, when the conversation is consistent (every tool call has its result). */
  onStep?: (outcomes: ToolOutcome[]) => void
}

export interface AgentResult {
  reply: string
  stop: StopReason
  steps: number
  usage: Usage
  outcomes: ToolOutcome[]
}

/**
 * The agent loop: ask the model, run the tools it asked for, give it the
 * results, repeat until it answers in plain text.
 */
export async function runAgent(options: AgentOptions): Promise<AgentResult> {
  const { toolbox, messages } = options
  const tracer = options.tracer ?? NO_TRACE
  const chat = tracer.chat(options.chat)
  const maxSteps = options.maxSteps ?? 12
  const usage: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 }
  const outcomes: ToolOutcome[] = []
  let reply = ''

  for (let step = 1; step <= maxSteps; step++) {
    const shown = options.view ? options.view(messages) : messages
    const response = await chat.complete({
      messages: [{ role: 'system', content: options.system() }, ...shown],
      tools: toolbox.specs(),
    })
    usage.inputTokens += response.usage.inputTokens
    usage.outputTokens += response.usage.outputTokens
    usage.costUsd += response.usage.costUsd
    reply = response.content || reply

    if (response.toolCalls.length === 0) {
      messages.push({ role: 'assistant', content: response.content })
      options.onStep?.([])
      return { reply, stop: 'answered', steps: step, usage, outcomes }
    }

    const results = await executeCalls(toolbox, response.toolCalls, tracer)
    // The assistant message and all its tool results go in together. A crash
    // between them would leave tool calls without answers, which no model accepts.
    messages.push(
      { role: 'assistant', content: response.content, toolCalls: response.toolCalls },
      ...results.map((result): Message => ({ role: 'tool', toolCallId: result.callId, content: result.content })),
    )
    outcomes.push(...results)
    options.onStep?.(results)

    if (results.some((result) => result.pause)) return { reply, stop: 'paused', steps: step, usage, outcomes }
  }
  return { reply, stop: 'max_steps', steps: maxSteps, usage, outcomes }
}

/**
 * Runs one step's tool calls. Neighbouring read-only calls run together;
 * anything that changes state runs alone, in the order the model gave.
 * Results come back in call order either way.
 */
async function executeCalls(toolbox: Toolbox, calls: ToolCall[], tracer: Tracer): Promise<ToolOutcome[]> {
  const results: ToolOutcome[] = []
  let batch: ToolCall[] = []
  const flush = async (): Promise<void> => {
    results.push(...(await Promise.all(batch.map((call) => toolbox.execute(call, tracer)))))
    batch = []
  }
  for (const call of calls) {
    if (toolbox.effectOf(call.name) === 'read') {
      batch.push(call)
    } else {
      await flush()
      results.push(await toolbox.execute(call, tracer))
    }
  }
  await flush()
  return results
}
