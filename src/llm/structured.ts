import { z } from 'zod'
import { StudioError } from '../util/errors.ts'
import type { ChatModel, Message, Usage } from './types.ts'

// Keywords that strict JSON-schema output does not accept from every vendor.
// They are taken out of the schema sent to the model and moved into the field's
// description, so the model still reads the limit; zod enforces it on the way back.
const UNSUPPORTED = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern', 'format', 'default'] as const

/** JSON Schema for a zod schema, in the subset strict structured output accepts. */
export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const root = z.toJSONSchema(schema) as Record<string, unknown>
  delete root['$schema']
  simplify(root)
  return root
}

function simplify(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(simplify)
    return
  }
  if (node === null || typeof node !== 'object') return
  const schema = node as Record<string, unknown>
  const limits: string[] = []
  for (const keyword of UNSUPPORTED) {
    if (keyword in schema) {
      if (keyword !== 'default') limits.push(`${keyword} ${JSON.stringify(schema[keyword])}`)
      delete schema[keyword]
    }
  }
  if (limits.length > 0) {
    const description = typeof schema['description'] === 'string' ? `${schema['description']} ` : ''
    schema['description'] = `${description}(${limits.join(', ')})`
  }
  Object.values(schema).forEach(simplify)
}

export interface Structured<T> {
  value: T
  usage: Usage
}

/**
 * Asks the model for JSON that matches `schema`. The reply is checked with zod;
 * if it does not pass, the model gets the problems back once and tries again.
 */
export async function completeStructured<T>(
  model: ChatModel,
  name: string,
  schema: z.ZodType<T>,
  messages: Message[],
): Promise<Structured<T>> {
  const json = { name, schema: jsonSchemaOf(schema) }
  const conversation = [...messages]
  const usage: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 }
  let problems = ''

  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await model.complete({ messages: conversation, json, maxTokens: 6000 })
    usage.inputTokens += response.usage.inputTokens
    usage.outputTokens += response.usage.outputTokens
    usage.costUsd += response.usage.costUsd

    const parsed = parseJson(response.content)
    const checked = parsed.ok ? schema.safeParse(parsed.value) : null
    if (checked?.success) return { value: checked.data, usage }

    problems = checked ? z.prettifyError(checked.error) : 'The reply was not valid JSON.'
    conversation.push(
      { role: 'assistant', content: response.content },
      { role: 'user', content: `That did not match the required shape:\n${problems}\nSend the corrected JSON only.` },
    )
  }
  throw new StudioError('vendor_error', `${model.id} did not return a valid ${name}: ${problems}`)
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  // Some models wrap JSON in a code fence even when asked not to.
  const body = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '')
  try {
    return { ok: true, value: JSON.parse(body) }
  } catch {
    return { ok: false }
  }
}
