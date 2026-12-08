import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approve, chatState, decline, sendMessage, startChat } from '../src/agent/session.ts'
import type { ChatRequest } from '../src/llm/types.ts'
import { renderTrace, summarizeTrace } from '../src/obs/trace.ts'
import { StudioError } from '../src/util/errors.ts'
import { loadFilm, shotStates } from '../src/workflows/film.ts'
import { call, PLAN_REPLIES, SCRIPT, SHOTS, testStudio } from './helpers.ts'

// The director agent end to end: scripted model, mock vendor, real database.
// The scripted replies stand in for every model call, the director's and its sub-agents'.

const PLAN = [call('plan_shots', { idea: 'The tortoise and the hare', shots: 3 }), ...PLAN_REPLIES, 'Here is the plan. What should change?']
const VERDICT_OK = JSON.stringify({ matches: true, issues: [], fix: '' })

const systemOf = (request: ChatRequest | undefined): string => request?.messages[0]?.content as string

test('idea to finished film: plan, stop for approval, render, review, report', async () => {
  const { studio, chat, mock, store, credits } = testStudio({
    replies: [
      ...PLAN,
      { content: 'This is ready to render.', toolCalls: [{ name: 'request_approval', arguments: {} }] },
      call('render_film'),
      call('review_film'),
      VERDICT_OK,
      VERDICT_OK,
      VERDICT_OK,
      'The film is done. It cost 56 credits and the review found no problems.',
    ],
  })
  const run = startChat(studio)

  const planned = await sendMessage(studio, run.id, 'Make a short film of the tortoise and the hare')
  assert.equal(planned.stop, 'answered')
  assert.equal(planned.reply, 'Here is the plan. What should change?')
  assert.ok(planned.projectId)
  assert.equal(loadFilm(store, planned.projectId).shots.length, 3)

  const asked = await sendMessage(studio, run.id, 'Looks good, make it')
  assert.equal(asked.stop, 'paused')
  assert.deepEqual(asked.pending, { credits: 56, steps: asked.pending?.steps, totalSeconds: 14 })
  assert.equal(asked.pending?.steps.length, 10)
  assert.equal(store.getRun(run.id).status, 'waiting')
  assert.equal(mock.submitted.length, 0, 'nothing is generated while the quote is unanswered')
  assert.equal(store.getProject(planned.projectId).budgetCredits, 0)

  const done = await approve(studio, run.id)
  assert.equal(done.stop, 'answered')
  assert.equal(done.pending, null)
  assert.match(done.reply, /cost 56 credits/)
  assert.equal(credits.balance(), 1000 - 56)
  assert.ok(store.getProject(planned.projectId).finalAssetId)
  assert.ok(shotStates(loadFilm(store, planned.projectId)).every((s) => s.clip === 'ready'))
  assert.equal(store.getRun(run.id).status, 'done')
  assert.equal(chat.requests.length, 12)

  // The trace shows who did what: the director's tool calls, with the sub-agents under them.
  const trace = renderTrace(store, run.id)
  assert.match(trace, /tool\s+plan_shots/)
  assert.match(trace, /\n {4}agent\s+scriptwriter/)
  assert.match(trace, /\n {4}agent\s+storyboard artist/)
  assert.match(trace, /\n {4}agent\s+storyboard editor/)
  assert.match(trace, /tool\s+render_film/)
  assert.equal(trace.match(/agent\s+reviewer: shot/g)?.length, 3)
  const summary = summarizeTrace(store, run.id)
  assert.equal(summary.llmCalls, 12)
  assert.equal(summary.toolCalls, 4)
  assert.equal(summary.errors, 0)
})

test('the model cannot spend before the user approves, and has no tool to approve with', async () => {
  const { studio, mock, credits, store } = testStudio({
    replies: [...PLAN, call('render_film'), call('approve_quote'), 'I need your approval first.'],
  })
  const run = startChat(studio)
  await sendMessage(studio, run.id, 'Make a film')

  const result = await sendMessage(studio, run.id, 'go')

  const toolMessages = chatState(studio, run.id).messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content as string))
  assert.equal(toolMessages[1].error.code, 'not_approved')
  assert.equal(toolMessages[2].error.code, 'unknown_tool')
  assert.equal(result.reply, 'I need your approval first.')
  assert.equal(mock.submitted.length, 0)
  assert.equal(credits.balance(), 1000)
  assert.equal(summarizeTrace(store, run.id).errors, 2, 'failed tool calls are marked in the trace')
  await assert.rejects(approve(studio, run.id), (err: unknown) => err instanceof StudioError && err.code === 'not_found')
})

test('auto mode approves by itself only up to the limit the user set', async () => {
  const within = testStudio({ replies: [...PLAN.slice(0, 4), call('request_approval'), call('render_film'), 'Done.'] })
  const run = startChat(within.studio, { mode: 'auto', autoApproveCredits: 100 })

  const made = await sendMessage(within.studio, run.id, 'Just make it')

  assert.equal(made.stop, 'answered')
  assert.equal(within.credits.balance(), 1000 - 56)
  assert.match(systemOf(within.chat.requests[0]), /Mode: auto/)

  const over = testStudio({ replies: [...PLAN.slice(0, 4), call('request_approval')] })
  const capped = startChat(over.studio, { mode: 'auto', autoApproveCredits: 40 })

  const stopped = await sendMessage(over.studio, capped.id, 'Just make it')

  assert.equal(stopped.stop, 'paused')
  assert.equal(stopped.pending?.credits, 56)
  assert.equal(stopped.reply, 'This will cost 56 credits for 10 steps. Approve?')
  assert.equal(over.mock.submitted.length, 0)
})

test('the prompt always shows the plan as it is now, including an edit made a moment ago', async () => {
  const { studio, chat } = testStudio({
    replies: [...PLAN, call('update_shot', { shot: 2, description: 'The hare snores under a tree.', duration_s: 8 }), 'Changed shot 2.'],
  })
  const run = startChat(studio)
  await sendMessage(studio, run.id, 'Make a film')
  assert.match(systemOf(chat.requests[0]), /No film yet/)

  await sendMessage(studio, run.id, 'Make the nap longer')

  const beforeEdit = systemOf(chat.requests.at(-2))
  const afterEdit = systemOf(chat.requests.at(-1))
  assert.match(beforeEdit, /2\. \[6s\] Forest path \| Hare \| picture missing, clip missing \| The hare lies down under a tree/)
  assert.match(afterEdit, /2\. \[8s\] Forest path \| Hare \| picture missing, clip missing \| The hare snores under a tree\./)
  assert.match(afterEdit, /Bringing it up to date costs 62 credits/)
  const editResult = JSON.parse(chatState(studio, run.id).messages.findLast((m) => m.role === 'tool')?.content as string)
  assert.equal(editResult.credits_to_update, 62)
})

test('what the agent is told to remember about the user is there in a later chat', async () => {
  const { studio, chat } = testStudio({
    replies: [call('remember', { scope: 'user', key: 'format', value: 'vertical 9:16, for phones' }), 'Noted.', 'Hello again.'],
  })
  const first = startChat(studio)
  await sendMessage(studio, first.id, 'I always want vertical videos')

  const second = startChat(studio)
  await sendMessage(studio, second.id, 'hi')

  assert.match(systemOf(chat.requests[0]), /What you know about the user\n- nothing yet/)
  assert.match(systemOf(chat.requests[2]), /What you know about the user\n- format: vertical 9:16, for phones/)
})

test('a chat carries on from the database, so the next message can come from another process', async () => {
  const { studio, store, chat } = testStudio({ replies: [...PLAN, 'It has three shots.'] })
  const run = startChat(studio)
  await sendMessage(studio, run.id, 'Make a film')

  // A second Studio object over the same database stands in for a new process.
  const later = { ...studio }
  const result = await sendMessage(later, run.id, 'How many shots?')

  assert.equal(result.reply, 'It has three shots.')
  assert.equal(result.projectId, store.getRun(run.id).projectId)
  assert.deepEqual(
    chat.requests.at(-1)?.messages.map((m) => m.role),
    ['system', 'user', 'assistant', 'tool', 'assistant', 'user'],
  )
})

test('saying something else, or declining, withdraws the quote', async () => {
  const { studio, mock } = testStudio({
    replies: [...PLAN, call('request_approval'), 'What would you like instead?', call('request_approval'), 'Understood, nothing was made.'],
  })
  const run = startChat(studio)
  await sendMessage(studio, run.id, 'Make a film')
  assert.equal((await sendMessage(studio, run.id, 'go')).stop, 'paused')

  const changed = await sendMessage(studio, run.id, 'Actually wait, make shot 1 shorter first')
  assert.equal(changed.pending, null)
  await assert.rejects(approve(studio, run.id), /no quote waiting/)

  assert.equal((await sendMessage(studio, run.id, 'ok now go')).stop, 'paused')
  const declined = await decline(studio, run.id, 'Too expensive.')
  assert.equal(declined.pending, null)
  assert.equal(chatState(studio, run.id).messages.findLast((m) => m.role === 'user')?.content, '[The user declined the quote.] Too expensive.')
  assert.equal(mock.submitted.length, 0)
})

test('a review that finds a problem is passed back to the director with the suggested fix', async () => {
  const bad = JSON.stringify({ matches: false, issues: ['A second hare appears in the background'], fix: 'Say that only one hare is in the frame.' })
  const { studio } = testStudio({
    replies: [
      ...PLAN.slice(0, 4),
      call('request_approval'),
      call('render_film'),
      call('review_film', { shots: [1] }),
      bad,
      'Shot 1 shows a second hare. Should I redo it?',
    ],
  })
  const run = startChat(studio, { mode: 'auto', autoApproveCredits: 100 })

  const result = await sendMessage(studio, run.id, 'Just make it')

  const review = JSON.parse(chatState(studio, run.id).messages.findLast((m) => m.role === 'tool')?.content as string)
  assert.deepEqual(review, {
    reviewed: 1,
    shots: [{ shot: 1, matches: false, issues: ['A second hare appears in the background'], fix: 'Say that only one hare is in the frame.', lookedAt: 'picture', repair: 'allowed, once' }],
  })
  assert.equal(result.reply, 'Shot 1 shows a second hare. Should I redo it?')
})

test('a shot the review fails twice is marked as having had its one repair', async () => {
  const bad = JSON.stringify({ matches: false, issues: ['A second hare appears'], fix: 'Only one hare.' })
  const { studio } = testStudio({
    replies: [
      ...PLAN.slice(0, 4),
      call('request_approval'),
      call('render_film'),
      call('review_film', { shots: [1] }),
      bad,
      call('update_shot', { shot: 1, description: 'Only the hare is in the frame. It laughs.' }),
      call('request_approval'),
      call('render_film'),
      call('review_film', { shots: [1] }),
      bad,
      'Shot 1 still shows a second hare after one repair. I left it.',
    ],
  })
  const run = startChat(studio, { mode: 'auto', autoApproveCredits: 200 })

  await sendMessage(studio, run.id, 'Just make it')

  const reviews = chatState(studio, run.id)
    .messages.filter((m) => m.role === 'tool')
    .map((m) => JSON.parse(m.content as string))
    .filter((result) => result.reviewed === 1)
  assert.equal(reviews[0].shots[0].repair, 'allowed, once')
  assert.equal(reviews[0].note, undefined)
  assert.match(reviews[1].shots[0].repair, /already tried/)
  assert.match(reviews[1].note, /Shot 1 failed again after its repair\. Do not edit or render it again/)
  assert.deepEqual(chatState(studio, run.id).failedReviews, { '1': 2 })
})
