import { AsyncLocalStorage } from 'node:async_hooks'
import type { Store } from '../domain/store.ts'
import type { EventType, Id } from '../domain/types.ts'
import type { ChatModel, ChatRequest, ChatResponse, Usage } from '../llm/types.ts'
import { errorMessage } from '../util/errors.ts'
import { newId } from '../util/ids.ts'

// A trace is a tree of spans for one run: model calls, tool calls, sub-agents.
// Each span is a row in `event` with its parent, timing, tokens and cost.
// The current span is carried by AsyncLocalStorage, so nested and parallel
// work lands under the right parent without passing ids around.

const MAX_FIELD_CHARS = 4000

export interface SpanResult {
  output?: unknown
  usage?: Partial<Usage>
  /** Marks the span as failed even though the work did not throw (a tool that returned an error result). */
  error?: string
}

/** Sent to a listener when a span starts and when it ends. This is what a UI shows as live progress. */
export interface SpanNotice {
  phase: 'start' | 'end'
  id: Id
  parentId: Id | null
  type: EventType
  name: string
  input: unknown
  error: string | null
}

export interface Tracer {
  readonly runId: Id | null
  span<T>(
    type: EventType,
    name: string,
    input: unknown,
    work: () => Promise<T>,
    describe?: (value: T) => SpanResult,
  ): Promise<T>
  /** The same model, with every call recorded as a span. */
  chat(model: ChatModel, label?: string): ChatModel
}

/** Used where nothing should be recorded, e.g. the plain CLI commands. */
export const NO_TRACE: Tracer = {
  runId: null,
  span: (_type, _name, _input, work) => work(),
  chat: (model) => model,
}

export class RunTracer implements Tracer {
  readonly runId: Id
  private readonly store: Store
  private readonly current = new AsyncLocalStorage<Id>()

  private readonly listener: ((notice: SpanNotice) => void) | undefined

  constructor(store: Store, runId: Id, listener?: (notice: SpanNotice) => void) {
    this.store = store
    this.runId = runId
    this.listener = listener
  }

  async span<T>(
    type: EventType,
    name: string,
    input: unknown,
    work: () => Promise<T>,
    describe: (value: T) => SpanResult = (value) => ({ output: value }),
  ): Promise<T> {
    const id = newId('evt')
    const parentId = this.current.getStore() ?? null
    const notice = { id, parentId, type, name, input: clip(input) }
    this.listener?.({ ...notice, phase: 'start', error: null })
    this.store.insertEvent({
      id,
      runId: this.runId,
      parentId,
      type,
      name,
      input: clip(input),
      output: null,
      error: null,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      startedAt: new Date().toISOString(),
      endedAt: null,
    })
    try {
      const value = await this.current.run(id, work)
      const { output, usage, error } = describe(value)
      this.store.endEvent(id, { output: clip(output), error: error ?? null, ...usage })
      this.listener?.({ ...notice, phase: 'end', error: error ?? null })
      return value
    } catch (err) {
      this.store.endEvent(id, { error: errorMessage(err) })
      this.listener?.({ ...notice, phase: 'end', error: errorMessage(err) })
      throw err
    }
  }

  chat(model: ChatModel, label?: string): ChatModel {
    const span = this.span.bind(this)
    return {
      id: model.id,
      complete(request: ChatRequest): Promise<ChatResponse> {
        return span(
          'llm',
          label ?? model.id,
          {
            model: model.id,
            messages: request.messages.length,
            lastMessage: lastText(request),
            tools: request.tools?.map((tool) => tool.name),
            json: request.json?.name,
          },
          () => model.complete(request),
          (response) => ({
            output: {
              content: response.content,
              toolCalls: response.toolCalls.map((call) => call.name + '(' + call.arguments + ')'),
            },
            usage: response.usage,
          }),
        )
      },
    }
  }
}

function lastText(request: ChatRequest): string {
  const last = request.messages.at(-1)
  if (!last) return ''
  if (typeof last.content === 'string') return last.content
  return last.content.map((part) => (part.type === 'text' ? part.text : '[image]')).join(' ')
}

/** Keeps trace rows small: long values are cut, with a note of how much was dropped. */
function clip(value: unknown): unknown {
  if (value === undefined) return undefined
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (text === undefined || text.length <= MAX_FIELD_CHARS) return value
  return text.slice(0, MAX_FIELD_CHARS) + '... [' + (text.length - MAX_FIELD_CHARS) + ' more characters]'
}

// ---- reading a trace ----------------------------------------------------------

export interface TraceSummary {
  runId: Id
  spans: number
  llmCalls: number
  toolCalls: number
  errors: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  durationMs: number
}

export function summarizeTrace(store: Store, runId: Id): TraceSummary {
  const events = store.listEvents(runId)
  const first = events[0]?.startedAt ?? ''
  const last = events.reduce((latest, event) => (event.endedAt && event.endedAt > latest ? event.endedAt : latest), first)
  return {
    runId,
    spans: events.length,
    llmCalls: events.filter((event) => event.type === 'llm').length,
    toolCalls: events.filter((event) => event.type === 'tool').length,
    errors: events.filter((event) => event.error !== null).length,
    inputTokens: events.reduce((sum, event) => sum + event.inputTokens, 0),
    outputTokens: events.reduce((sum, event) => sum + event.outputTokens, 0),
    costUsd: events.reduce((sum, event) => sum + event.costUsd, 0),
    durationMs: first && last ? Date.parse(last) - Date.parse(first) : 0,
  }
}

/** The trace as an indented tree, one line per span. */
export function renderTrace(store: Store, runId: Id): string {
  const events = store.listEvents(runId)
  const children = new Map<Id | null, typeof events>()
  for (const event of events) {
    const list = children.get(event.parentId) ?? []
    list.push(event)
    children.set(event.parentId, list)
  }
  const lines: string[] = []
  const walk = (parentId: Id | null, depth: number): void => {
    for (const event of children.get(parentId) ?? []) {
      const ms = event.endedAt ? Date.parse(event.endedAt) - Date.parse(event.startedAt) : null
      const parts = [
        '  '.repeat(depth) + event.type.padEnd(8),
        event.name,
        ms === null ? 'open' : ms + 'ms',
        event.inputTokens + event.outputTokens > 0 ? event.inputTokens + '+' + event.outputTokens + ' tok' : '',
        event.costUsd > 0 ? '$' + event.costUsd.toFixed(4) : '',
        event.error ? 'ERROR: ' + event.error : '',
      ]
      lines.push(parts.filter(Boolean).join('  '))
      walk(event.id, depth + 1)
    }
  }
  walk(null, 0)
  return lines.join('\n')
}
