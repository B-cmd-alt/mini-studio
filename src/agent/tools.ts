import { z } from 'zod'
import { jsonSchemaOf } from '../llm/structured.ts'
import type { ToolCall, ToolSpec } from '../llm/types.ts'
import { NO_TRACE } from '../obs/trace.ts'
import type { Tracer } from '../obs/trace.ts'
import { errorMessage, StudioError } from '../util/errors.ts'

/**
 * read:  looks something up. Safe to run in parallel and to repeat.
 * write: changes the plan or memory. Free, but order matters.
 * spend: costs credits.
 */
export type ToolEffect = 'read' | 'write' | 'spend'

/** Returned by a tool that needs the user before the agent can go on. The turn ends after this step. */
export class Pause {
  readonly content: unknown
  constructor(content: unknown) {
    this.content = content
  }
}

export interface Tool<Args = unknown> {
  name: string
  description: string
  schema: z.ZodType<Args>
  effect: ToolEffect
  run(args: Args): unknown
}

/** Keeps the argument type tied to the schema, so `run` is checked against it. */
export function defineTool<Args>(tool: Tool<Args>): Tool<Args> {
  return tool
}

export interface ToolOutcome {
  callId: string
  name: string
  ok: boolean
  /** What goes back to the model: a JSON string. */
  content: string
  pause: boolean
}

const MAX_RESULT_CHARS = 12_000

/**
 * The agent's tools. `execute` never throws: a call the model got wrong, and a
 * tool that failed, both come back as an error result the model can read and
 * act on. That is what lets it fix a bad argument instead of ending the turn.
 */
export class Toolbox {
  // `any` because the box holds tools with different argument types; each
  // call is checked against its own schema in `execute`.
  private readonly tools = new Map<string, Tool<any>>()

  constructor(tools: readonly Tool<any>[]) {
    for (const tool of tools) {
      if (this.tools.has(tool.name)) throw new StudioError('config', `Two tools are named ${tool.name}`)
      this.tools.set(tool.name, tool)
    }
  }

  specs(): ToolSpec[] {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: jsonSchemaOf(tool.schema),
    }))
  }

  effectOf(name: string): ToolEffect | null {
    return this.tools.get(name)?.effect ?? null
  }

  /** Runs one call and records it as a span. A call that comes back as an error result is marked failed in the trace. */
  execute(call: ToolCall, tracer: Tracer = NO_TRACE): Promise<ToolOutcome> {
    return tracer.span(
      'tool',
      call.name,
      call.arguments,
      () => this.run(call),
      (outcome) => ({ output: outcome.content, error: outcome.ok ? undefined : outcome.content }),
    )
  }

  private async run(call: ToolCall): Promise<ToolOutcome> {
    const failed = (code: string, message: string): ToolOutcome => ({
      callId: call.id,
      name: call.name,
      ok: false,
      content: JSON.stringify({ error: { code, message } }),
      pause: false,
    })

    const tool = this.tools.get(call.name)
    if (!tool) return failed('unknown_tool', `There is no tool "${call.name}". Tools: ${[...this.tools.keys()].join(', ')}`)

    let raw: unknown
    try {
      raw = call.arguments.trim() === '' ? {} : JSON.parse(call.arguments)
    } catch {
      return failed('invalid_json', 'The arguments were not valid JSON')
    }
    const parsed = tool.schema.safeParse(raw)
    if (!parsed.success) return failed('invalid_arguments', z.prettifyError(parsed.error))

    try {
      const result = await tool.run(parsed.data)
      const pause = result instanceof Pause
      return { callId: call.id, name: call.name, ok: true, content: serialize(pause ? result.content : result), pause }
    } catch (err) {
      return failed(err instanceof StudioError ? err.code : 'internal', errorMessage(err))
    }
  }
}

function serialize(value: unknown): string {
  const text = JSON.stringify(value ?? { ok: true })
  if (text.length <= MAX_RESULT_CHARS) return text
  return JSON.stringify({ truncated: true, note: `The result was ${text.length} characters; only the start is shown.`, start: text.slice(0, MAX_RESULT_CHARS) })
}
