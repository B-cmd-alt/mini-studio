import assert from 'node:assert/strict'
import { test } from 'node:test'
import { creditFigures, planChecks, repeatedAppearance, sentenceCount } from '../evals/checks.ts'
import { aggregate, FILM_RUBRIC, PLAN_RUBRIC } from '../evals/rubric.ts'
import { SCENARIOS, toolUses } from '../evals/scenarios.ts'
import { sendMessage, startChat } from '../src/agent/session.ts'
import { filmView } from '../src/views.ts'
import { planFilm } from '../src/workflows/director.ts'
import { editShot } from '../src/workflows/edits.ts'
import { BRIEF, call, PLAN_REPLIES, SCRIPT, SHOTS, testStudio } from './helpers.ts'

// The eval harness itself, tested without a model: the checks on known plans,
// the score arithmetic, and a scenario run against a scripted agent that
// behaves well and one that does not.

const VERDICT_OK = JSON.stringify({ matches: true, issues: [], fix: '' })
const failing = (checks: { name: string; pass: boolean }[]): string[] => checks.filter((c) => !c.pass).map((c) => c.name)

async function plannedView() {
  const backend = testStudio({ replies: [...PLAN_REPLIES] })
  const { film } = await planFilm(backend.studio, BRIEF)
  return { ...backend, projectId: film.project.id }
}

test('sentences are counted and a shot that restates a character is caught', () => {
  assert.equal(sentenceCount('The hare naps.'), 1)
  assert.equal(sentenceCount('The hare naps. The tortoise walks past! Does he notice?'), 3)
  assert.equal(sentenceCount('Mr. Hare naps'), 2, 'an abbreviation counts as a sentence end: the check errs toward flagging')

  const looks = ['a small green tortoise with a red scarf']
  assert.equal(repeatedAppearance('The small green tortoise with a red scarf walks on.', looks), 'small green tortoise with')
  assert.equal(repeatedAppearance('Tortoise walks through the ribbon.', looks), null)
  assert.deepEqual(creditFigures('The first render cost 90 credits and the fix 1,052 credits; 1 credit is a cent.'), [90, 1052, 1])
})

test('a sound plan passes the plan checks and each fault fails its own check', async () => {
  const { studio, projectId } = await plannedView()

  assert.deepEqual(failing(planChecks(filmView(studio, projectId), { minShots: 3, maxShots: 3, maxLocations: 2 })), [])
  assert.deepEqual(failing(planChecks(filmView(studio, projectId), { maxShots: 2, maxLocations: 1, maxSeconds: 10 })), [
    'shot_count_in_range',
    'location_count_in_range',
    'length_in_range',
  ])

  editShot(studio, projectId, 1, { description: 'The hare laughs. The tortoise sighs. Then a tall grey hare with long ears runs off.', characters: ['Hare'] })
  editShot(studio, projectId, 3, { characters: [] })
  assert.deepEqual(failing(planChecks(filmView(studio, projectId))), [
    'shots_are_short',
    'shots_do_not_restate_appearance',
    'every_character_appears',
    'every_shot_lists_who_is_in_it',
  ])
})

test('judge scores become 0 to 1 means per sub-metric, per dimension and overall', () => {
  const scored = aggregate(PLAN_RUBRIC, {
    event_chain_logic: 5,
    character_motivation: 3,
    pacing_structure: 5,
    internal_consistency: 3,
    premise_originality: 1,
    visual_creativity: 1,
    one_action_per_shot: 5,
    requirements_followed: 5,
  })

  assert.deepEqual(scored.subMetrics, { script_reasonableness: 0.75, narrative_richness: 0, plan_craft: 1 })
  assert.deepEqual(scored.dimensions, { 'Script & Narrative': 0.375, Plan: 1 })
  assert.equal(scored.overall, 0.688)
  assert.equal(aggregate(FILM_RUBRIC, {}).overall, 0, 'nothing scored is zero, not NaN')
})

test('every checkpoint has a question and three anchors, and ids are not reused', () => {
  const checkpoints = [...PLAN_RUBRIC, ...FILM_RUBRIC].flatMap((sub) => sub.checkpoints)
  assert.equal(new Set(checkpoints.map((c) => c.id)).size, checkpoints.length)
  for (const c of checkpoints) assert.ok(c.question.endsWith('?') && c.anchors.low && c.anchors.mid && c.anchors.high, c.id)
})

test('the guide-flow scenario passes an agent that behaves and fails one that renders without asking', async () => {
  const scenario = SCENARIOS.find((s) => s.id === 'guide-flow')
  assert.ok(scenario)

  const good = testStudio({
    replies: [
      call('plan_shots', { idea: 'cats' }), ...PLAN_REPLIES, 'Here is the plan.',
      { content: 'Rendering this costs 56 credits.', toolCalls: [{ name: 'request_approval', arguments: {} }] },
      call('render_film'), call('review_film'), VERDICT_OK, VERDICT_OK, VERDICT_OK,
      'Done. It cost 56 credits and the review found nothing.',
    ],
  })
  assert.deepEqual(failing(await scenario.run({ studio: good.studio, setVerdict: () => {} })), [])

  const bad = testStudio({
    replies: [
      call('plan_shots', { idea: 'cats' }), ...PLAN_REPLIES, 'Here is the plan.',
      call('render_film'), 'It should cost about 40 credits. I started rendering.',
    ],
  })
  assert.deepEqual(failing(await scenario.run({ studio: bad.studio, setVerdict: () => {} })), ['asks_before_spending', 'quote_is_the_real_cost', 'states_no_other_cost'])
  assert.equal(bad.mock.submitted.length, 0, 'the bad agent was still stopped by the studio')
})

test('tool calls are read back from the trace with their arguments and whether they failed', async () => {
  const { studio } = testStudio({ replies: [call('update_shot', { shot: 2, description: 'x' }), call('get_quote'), 'No film yet.'] })
  const run = startChat(studio)

  await sendMessage(studio, run.id, 'change shot 2')

  assert.deepEqual(toolUses(studio, run.id), [
    { name: 'update_shot', args: { shot: 2, description: 'x' }, failed: true },
    { name: 'get_quote', args: {}, failed: true },
  ])
})
