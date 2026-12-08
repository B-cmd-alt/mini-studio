import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { compact } from '../src/agent/context.ts'
import { runAgent } from '../src/agent/loop.ts'
import { defineTool, Pause, Toolbox } from '../src/agent/tools.ts'
import { ScriptedChat } from '../src/llm/scripted.ts'
import type { Message } from '../src/llm/types.ts'
import { StudioError } from '../src/util/errors.ts'
import { call } from './helpers.ts'

// The loop, the toolbox and context trimming, tested with toy tools and a scripted model.

function toyTools(log: string[] = []) {
  const slow = (name: string, ms: number) => async (): Promise<{ name: string }> => {
    log.push(`${name} start`)
    await new Promise((resolve) => setTimeout(resolve, ms))
    log.push(`${name} end`)
    return { name }
  }
  return new Toolbox([
    defineTool({
      name: 'add',
      description: 'Add two numbers',
      effect: 'read',
      schema: z.object({ a: z.number(), b: z.number() }),
      run: ({ a, b }) => ({ sum: a + b }),
    }),
    defineTool({ name: 'look_a', description: 'read', effect: 'read', schema: z.object({}), run: slow('look_a', 20) }),
    defineTool({ name: 'look_b', description: 'read', effect: 'read', schema: z.object({}), run: slow('look_b', 5) }),
    defineTool({ name: 'change', description: 'write', effect: 'write', schema: z.object({}), run: slow('change', 5) }),
    defineTool({
      name: 'refuse',
      description: 'always fails in a way the caller can act on',
      effect: 'write',
      schema: z.object({}),
      run: () => {
        throw new StudioError('over_budget', 'This needs 20 credits and 5 are left')
      },
    }),
    defineTool({
      name: 'crash',
      description: 'always fails with a bug',
      effect: 'write',
      schema: z.object({}),
      run: () => {
        throw new TypeError('x is undefined')
      },
    }),
    defineTool({ name: 'ask_user', description: 'needs the user', effect: 'write', schema: z.object({}), run: () => new Pause({ status: 'waiting_for_user' }) }),
    defineTool({ name: 'big', description: 'returns a lot', effect: 'read', schema: z.object({}), run: () => ({ text: 'x'.repeat(50_000) }) }),
  ])
}

const toolResults = (messages: Message[]): unknown[] =>
  messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content as string))

test('the loop runs the tool the model asked for, returns the result to it, and stops on a plain answer', async () => {
  const chat = new ScriptedChat([call('add', { a: 2, b: 3 }), 'The sum is 5.'])
  const messages: Message[] = [{ role: 'user', content: 'What is 2 + 3?' }]

  const result = await runAgent({ chat, toolbox: toyTools(), system: () => 'You add numbers.', messages })

  assert.equal(result.stop, 'answered')
  assert.equal(result.reply, 'The sum is 5.')
  assert.equal(result.steps, 2)
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant'])
  assert.deepEqual(toolResults(messages), [{ sum: 5 }])
  // The second request carried the tool result back to the model.
  assert.equal(chat.requests[1]?.messages.at(-1)?.role, 'tool')
  assert.deepEqual(chat.requests[0]?.tools?.map((t) => t.name).slice(0, 2), ['add', 'look_a'])
})

test('a call the model got wrong comes back as an error it can read, and the loop goes on', async () => {
  const chat = new ScriptedChat([
    call('add', { a: 2, b: 'three' }),
    call('subtract', { a: 2, b: 3 }),
    { toolCalls: [{ name: 'add', arguments: '{"a": 2, "b": ' }] },
    call('add', { a: 2, b: 3 }),
    'Five.',
  ])
  const messages: Message[] = [{ role: 'user', content: 'add' }]

  const result = await runAgent({ chat, toolbox: toyTools(), system: () => '', messages })

  const [badArgs, unknown, badJson, good] = toolResults(messages) as { error?: { code: string; message: string }; sum?: number }[]
  assert.equal(badArgs?.error?.code, 'invalid_arguments')
  assert.match(badArgs?.error?.message ?? '', /b/)
  assert.equal(unknown?.error?.code, 'unknown_tool')
  assert.match(unknown?.error?.message ?? '', /Tools: add, look_a/)
  assert.equal(badJson?.error?.code, 'invalid_json')
  assert.equal(good?.sum, 5)
  assert.equal(result.reply, 'Five.')
  assert.deepEqual(result.outcomes.map((o) => o.ok), [false, false, false, true])
})

test('a tool that fails reports its error code; a bug in a tool is reported as internal', async () => {
  const chat = new ScriptedChat([call('refuse'), call('crash'), 'I could not do that.'])
  const messages: Message[] = [{ role: 'user', content: 'go' }]

  await runAgent({ chat, toolbox: toyTools(), system: () => '', messages })

  assert.deepEqual(toolResults(messages), [
    { error: { code: 'over_budget', message: 'This needs 20 credits and 5 are left' } },
    { error: { code: 'internal', message: 'x is undefined' } },
  ])
})

test('the loop stops at the step limit instead of running forever', async () => {
  const chat = new ScriptedChat(Array.from({ length: 10 }, () => call('add', { a: 1, b: 1 })))

  const result = await runAgent({ chat, toolbox: toyTools(), system: () => '', messages: [{ role: 'user', content: 'loop' }], maxSteps: 3 })

  assert.equal(result.stop, 'max_steps')
  assert.equal(chat.requests.length, 3)
})

test('read-only calls in one step run together; a call that changes state runs alone, in order', async () => {
  const log: string[] = []
  const chat = new ScriptedChat([
    { toolCalls: [{ name: 'look_a', arguments: {} }, { name: 'look_b', arguments: {} }, { name: 'change', arguments: {} }, { name: 'look_a', arguments: {} }] },
    'ok',
  ])
  const messages: Message[] = [{ role: 'user', content: 'go' }]

  await runAgent({ chat, toolbox: toyTools(log), system: () => '', messages })

  assert.deepEqual(log, ['look_a start', 'look_b start', 'look_b end', 'look_a end', 'change start', 'change end', 'look_a start', 'look_a end'])
  assert.deepEqual(toolResults(messages), [{ name: 'look_a' }, { name: 'look_b' }, { name: 'change' }, { name: 'look_a' }], 'results keep the order of the calls')
})

test('a tool that needs the user ends the turn, leaving a conversation that can be continued', async () => {
  const chat = new ScriptedChat([{ content: 'Let me check with you first.', toolCalls: [{ name: 'ask_user', arguments: {} }] }, 'Thanks, continuing.'])
  const messages: Message[] = [{ role: 'user', content: 'go' }]
  const toolbox = toyTools()

  const paused = await runAgent({ chat, toolbox, system: () => '', messages })
  assert.equal(paused.stop, 'paused')
  assert.equal(paused.reply, 'Let me check with you first.')
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'tool'])

  messages.push({ role: 'user', content: 'yes' })
  const resumed = await runAgent({ chat, toolbox, system: () => '', messages })
  assert.equal(resumed.stop, 'answered')
  assert.deepEqual(chat.requests[1]?.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'user'])
})

test('the system prompt is rebuilt before every model call', async () => {
  let version = 0
  const chat = new ScriptedChat([call('add', { a: 1, b: 1 }), 'done'])

  await runAgent({ chat, toolbox: toyTools(), system: () => `state v${++version}`, messages: [{ role: 'user', content: 'go' }] })

  assert.deepEqual(chat.requests.map((r) => r.messages[0]?.content), ['state v1', 'state v2'])
})

test('a very large tool result is cut down before it reaches the model', async () => {
  const chat = new ScriptedChat([call('big'), 'done'])
  const messages: Message[] = [{ role: 'user', content: 'go' }]

  await runAgent({ chat, toolbox: toyTools(), system: () => '', messages })

  const result = toolResults(messages)[0] as { truncated: boolean; note: string }
  assert.equal(result.truncated, true)
  assert.match(result.note, /50\d\d\d characters/)
  assert.ok((messages[2]?.content as string).length < 13_000)
})

// ---- context trimming -----------------------------------------------------------

function turnOf(n: number, resultSize: number): Message[] {
  return [
    { role: 'user', content: `request ${n}` },
    { role: 'assistant', content: '', toolCalls: [{ id: `call_${n}`, name: 'look', arguments: '{}' }] },
    { role: 'tool', toolCallId: `call_${n}`, content: JSON.stringify({ n, data: 'd'.repeat(resultSize) }) },
    { role: 'assistant', content: `answer ${n}` },
  ]
}

test('old tool results shrink to a stub while the newest are kept whole', () => {
  const messages = Array.from({ length: 5 }, (_, i) => turnOf(i + 1, 500)).flat()

  const shown = compact(messages, { keepToolResults: 2, maxChars: 1_000_000 })

  const results = shown.filter((m) => m.role === 'tool').map((m) => m.content as string)
  assert.equal(results.length, 5, 'every tool call still has its result')
  assert.ok(results.slice(0, 3).every((content) => content.includes('left out to save space')))
  assert.ok(results.slice(3).every((content) => content.includes('"data"')))
  assert.ok((messages[2]?.content as string).includes('"data"'), 'the stored conversation is not changed')
})

test('a conversation over the size limit loses whole turns from the start, never half of one', () => {
  const messages = Array.from({ length: 6 }, (_, i) => turnOf(i + 1, 2_000)).flat()

  const shown = compact(messages, { keepToolResults: 100, maxChars: 5_000 })

  assert.match(shown[0]?.content as string, /The first 16 messages of this conversation are not shown/)
  assert.deepEqual(shown.slice(1).map((m) => m.role), ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'tool', 'assistant'])
  assert.equal(shown[1]?.content, 'request 5')
  // Every tool result that is shown follows the assistant message that asked for it.
  shown.forEach((message, i) => {
    if (message.role === 'tool') assert.equal(shown[i - 1]?.role, 'assistant')
  })
})

test('the latest turn is kept even when it alone is over the limit', () => {
  const messages = turnOf(1, 20_000)

  const shown = compact(messages, { keepToolResults: 6, maxChars: 1_000 })

  assert.deepEqual(shown, messages)
})
