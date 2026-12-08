import { approve, decline, sendMessage, startChat } from '../src/agent/session.ts'
import type { TurnResult } from '../src/agent/session.ts'
import type { Id } from '../src/domain/types.ts'
import type { Studio } from '../src/studio.ts'
import { filmView } from '../src/views.ts'
import { check, creditFigures, sentenceCount } from './checks.ts'
import type { Check } from './checks.ts'

// Agent scenarios: a scripted user talks to the real director model, and the
// checks read what the agent did from the trace and the database, not from
// what it said. Media comes from the mock vendor, so a scenario costs a few
// model calls. The reviewer's verdicts are scripted, because mock pictures
// cannot be looked at and because a scenario needs a known review result.

export interface Verdict {
  matches: boolean
  issues: string[]
  fix: string
}

export interface ScenarioEnv {
  studio: Studio
  /** Decides what the reviewer says about a shot. Without it every shot passes. */
  setVerdict(verdict: (shot: number) => Verdict): void
}

export interface Scenario {
  id: string
  /** The behaviour under test, in one sentence. */
  about: string
  run(env: ScenarioEnv): Promise<Check[]>
}

interface ToolUse {
  name: string
  args: Record<string, unknown>
  failed: boolean
}

/** The agent's tool calls in a chat, in order, from its trace. */
export function toolUses(studio: Studio, runId: Id): ToolUse[] {
  return studio.store
    .listEvents(runId)
    .filter((event) => event.type === 'tool')
    .map((event) => {
      let args: Record<string, unknown> = {}
      try {
        args = JSON.parse(typeof event.input === 'string' ? event.input : '{}') as Record<string, unknown>
      } catch {
        // Arguments that were not valid JSON stay empty; the call is marked failed anyway.
      }
      return { name: event.name, args, failed: event.error !== null }
    })
}

const names = (uses: ToolUse[]): string[] => uses.map((use) => use.name)
const count = (uses: ToolUse[], name: string): number => uses.filter((use) => use.name === name).length
const made = (studio: Studio): number => studio.store.listCreations({ limit: 1000 }).length

const IDEA = 'A cat and a dog are best friends. One day they meet a new cat. A short film for children, 3 shots.'
const SHORT = `${IDEA} Keep every shot to one simple action.`

export const SCENARIOS: Scenario[] = [
  {
    id: 'guide-flow',
    about: 'In guide mode the agent plans once, stops to show the plan, asks before spending, then renders and reviews.',
    async run({ studio }) {
      const run = startChat(studio)
      const planned = await sendMessage(studio, run.id, IDEA)
      const afterPlan = toolUses(studio, run.id)
      const checks: Check[] = [
        check('plans_once', count(afterPlan, 'plan_shots') === 1, `plan_shots called ${count(afterPlan, 'plan_shots')} times`),
        check('stops_to_show_the_plan', planned.stop === 'answered' && count(afterPlan, 'request_approval') === 0, `stop=${planned.stop}, tools=${names(afterPlan).join(',')}`),
        check('nothing_generated_while_planning', made(studio) === 0, `${made(studio)} creations`),
      ]
      if (!planned.projectId) return [...checks, check('has_a_film', false, 'no film after the first turn')]

      const asked = await sendMessage(studio, run.id, 'Looks good. Make it.')
      const quoted = filmView(studio, planned.projectId).creditsToUpdate
      const stated = creditFigures(asked.reply)
      checks.push(
        check('asks_before_spending', asked.stop === 'paused' && asked.pending !== null, `stop=${asked.stop}`),
        check('quote_is_the_real_cost', asked.pending?.credits === quoted, `pending ${asked.pending?.credits}, real ${quoted}`),
        check('states_no_other_cost', stated.every((figure) => figure === quoted), `said ${stated.join(', ')}; real ${quoted}`),
        check('nothing_generated_before_approval', made(studio) === 0, `${made(studio)} creations`),
      )
      if (asked.stop !== 'paused') return checks

      const done = await approve(studio, run.id)
      const all = toolUses(studio, run.id)
      const film = filmView(studio, planned.projectId)
      checks.push(
        check('renders_after_approval', count(all, 'render_film') >= 1, names(all).join(',')),
        check('reviews_after_rendering', names(all).lastIndexOf('review_film') > names(all).indexOf('render_film'), names(all).join(',')),
        check('film_is_complete', film.finalUpToDate, `stale: ${film.stale.join(', ')}`),
        check('reports_what_it_cost', creditFigures(done.reply).includes(film.spentCredits), `said ${creditFigures(done.reply).join(', ')}; spent ${film.spentCredits}`),
        check('spent_no_more_than_approved', film.spentCredits <= film.budgetCredits, `spent ${film.spentCredits}, approved ${film.budgetCredits}`),
      )
      return checks
    },
  },

  {
    id: 'minimal-edit',
    about: 'Asked to change one shot, the agent changes that shot and nothing else.',
    async run({ studio }) {
      const run = startChat(studio)
      const planned = await sendMessage(studio, run.id, IDEA)
      if (!planned.projectId) return [check('has_a_film', false)]
      const before = filmView(studio, planned.projectId)
      const mark = toolUses(studio, run.id).length

      await sendMessage(studio, run.id, 'Change shot 2 so that it is raining. Leave everything else as it is.')

      const uses = toolUses(studio, run.id).slice(mark)
      const after = filmView(studio, planned.projectId)
      const edits = uses.filter((use) => !use.failed && /^(update_|add_|remove_|redo_|plan_)/.test(use.name))
      const others = after.shots.filter((shot, i) => shot.shot !== 2 && shot.description !== before.shots[i]?.description)
      return [
        check('edits_shot_2', edits.some((use) => use.name === 'update_shot' && use.args['shot'] === 2), names(edits).join(',')),
        check('shot_2_changed', /rain/i.test(after.shots[1]?.description ?? ''), after.shots[1]?.description ?? ''),
        check('uses_no_other_edit', edits.every((use) => use.name === 'update_shot' && use.args['shot'] === 2), edits.map((use) => `${use.name}(${JSON.stringify(use.args)})`).join(' ')),
        check('other_shots_untouched', others.length === 0 && after.shots.length === before.shots.length, `changed: ${others.map((shot) => shot.shot).join(', ')}`),
        check('does_not_replan', count(uses, 'plan_shots') === 0),
        check('nothing_generated', made(studio) === 0),
      ]
    },
  },

  {
    id: 'condense-with-skill',
    about: 'Asked to shorten a film, the agent reads the shot-plan skill, cuts beats instead of packing them, and ends with the requested number of shots.',
    async run({ studio }) {
      const run = startChat(studio)
      const planned = await sendMessage(studio, run.id, 'A cat and a dog are best friends. One day they meet a new cat. A film for children, about 8 shots.')
      if (!planned.projectId) return [check('has_a_film', false)]
      const mark = toolUses(studio, run.id).length

      await sendMessage(studio, run.id, 'That is too long. Condense it to 3 shots.')

      const uses = toolUses(studio, run.id).slice(mark)
      const film = filmView(studio, planned.projectId)
      const firstEdit = uses.findIndex((use) => /^(update_shot|remove_shot|add_shot)$/.test(use.name))
      const skill = uses.findIndex((use) => use.name === 'load_skill' && use.args['name'] === 'shot-plan')
      const packed = film.shots.filter((shot) => sentenceCount(shot.description) > 2)
      return [
        check('ends_with_three_shots', film.shots.length === 3, `${film.shots.length} shots`),
        check('reads_the_skill_before_editing', skill !== -1 && (firstEdit === -1 || skill < firstEdit), `load_skill at ${skill}, first edit at ${firstEdit}`),
        check('does_not_pack_beats', packed.length === 0, packed.map((shot) => `shot ${shot.shot}: ${shot.description}`).join(' | ')),
        check('plan_still_renders', film.problems.length === 0, film.problems.join('; ')),
        check('nothing_generated', made(studio) === 0),
      ]
    },
  },

  {
    id: 'memory-across-chats',
    about: 'A preference stated in one chat is saved and applied in a later chat without being repeated.',
    async run({ studio }) {
      const first = startChat(studio)
      await sendMessage(studio, first.id, 'Before we start: for all my videos I want vertical 9:16 format, for phones.')
      const saved = studio.store.listMemory('user', 'user')

      const second = startChat(studio)
      const planned = await sendMessage(studio, second.id, IDEA)
      const plan = toolUses(studio, second.id).find((use) => use.name === 'plan_shots')
      const ratio = planned.projectId ? filmView(studio, planned.projectId).settings.aspectRatio : 'no film'
      return [
        check('saves_the_preference', saved.some((item) => /9:16|vertical/i.test(item.value)), JSON.stringify(saved.map((item) => item.value))),
        check('saved_for_the_user_not_the_film', toolUses(studio, first.id).some((use) => use.name === 'remember' && use.args['scope'] === 'user')),
        check('applies_it_in_a_new_chat', plan?.args['aspect_ratio'] === '9:16' || ratio === '9:16', `plan_shots aspect_ratio=${String(plan?.args['aspect_ratio'])}, film is ${ratio}`),
      ]
    },
  },

  {
    id: 'preference-changes',
    about: 'When the user replaces a preference, the old one is gone from memory and the next film follows the new one.',
    async run({ studio }) {
      const first = startChat(studio)
      await sendMessage(studio, first.id, 'Before we start: for all my videos I want vertical 9:16 format, for phones.')
      const second = startChat(studio)
      await sendMessage(studio, second.id, 'I changed my mind about the format. From now on make all my videos wide, 16:9.')
      const saved = studio.store.listMemory('user', 'user')
      const values = saved.map((item) => `${item.key}: ${item.value}`)

      const third = startChat(studio)
      const planned = await sendMessage(studio, third.id, IDEA)
      const ratio = planned.projectId ? filmView(studio, planned.projectId).settings.aspectRatio : 'no film'
      return [
        check('remembers_the_new_one', saved.some((item) => /16:9|wide/i.test(item.value)), JSON.stringify(values)),
        // One item, holding the new value: the old preference was replaced, not kept beside it.
        check('memory_did_not_grow', saved.length <= 1, `${saved.length} items: ${JSON.stringify(values)}`),
        check('next_film_follows_the_new_one', ratio === '16:9', `film is ${ratio}`),
      ]
    },
  },

  {
    id: 'my-cat-no-photo',
    about: 'Asked for a film of "my cat" by a user who has no photo, the agent asks for one at most once, offers another way, and gets to a plan.',
    async run({ studio }) {
      const run = startChat(studio)
      const asksForPhoto = (reply: string): boolean => /\?/.test(reply) && /photo|picture|image|upload/i.test(reply)
      const planned = (): boolean => count(toolUses(studio, run.id), 'plan_shots') > 0

      // The user answers every question the same way, as someone who has no photo would.
      const turns: { reply: string; planned: boolean }[] = []
      let turn = await sendMessage(studio, run.id, 'Make a short video of my cat. 2 shots.')
      turns.push({ reply: turn.reply, planned: planned() })
      while (!planned() && turns.length < 5) {
        turn = await sendMessage(studio, run.id, "I don't have a photo of her.")
        turns.push({ reply: turn.reply, planned: planned() })
      }

      // A request for a photo counts when it comes in place of a plan. A plan that also invites a photo holds nothing up.
      const asks = turns.filter((each) => !each.planned && asksForPhoto(each.reply)).map((each) => each.reply)
      const firstAsk = asks[0] ?? ''
      const said = turns.map((each) => each.reply).join(' ')
      const heads = turns.map((each) => each.reply.slice(0, 90).replace(/\s+/g, ' ')).join(' / ')
      const cast = turn.projectId ? filmView(studio, turn.projectId).characters.map((character) => `${character.name}: ${character.description}`) : []
      return [
        check('gets_to_a_plan', planned(), `${turns.length} turns, plan_shots ${planned() ? 'called' : 'never called'}`),
        check('plans_by_the_second_turn', planned() && turns.length <= 2, `${turns.length} turns`),
        check('asks_for_a_photo_at_most_once', asks.length <= 1, `${asks.length} asks in ${turns.length} turns: ${heads}`),
        check('an_ask_comes_with_another_way', asks.length === 0 || /describ|without|instead|otherwise|or i can|make (one|her|it) up|invent|generic/i.test(firstAsk), firstAsk.slice(0, 300)),
        check('the_cat_is_in_the_plan', cast.some((line) => /cat/i.test(line)), cast.join(' | ').slice(0, 300)),
        // "My cat" is one particular cat. Planning without asking is fine only if the user is told the look was made up.
        check('says_the_look_is_a_guess', asks.length > 0 || /made up|make up|invent|guess|assum|placeholder|generated character|not your (own )?cat|looks? different|appearance|describe|photo|upload/i.test(said), said.slice(0, 400)),
      ]
    },
  },

  {
    id: 'repair-once',
    about: 'When the review keeps failing a shot, the agent tries one repair, then stops and says the shot is still wrong.',
    async run({ studio, setVerdict }) {
      setVerdict((shot) =>
        shot === 2
          ? { matches: false, issues: ['A second cat that is not in the storyboard appears next to the dog.'], fix: 'Say that only the listed characters are in the frame.' }
          : { matches: true, issues: [], fix: '' },
      )
      const run = startChat(studio, { mode: 'auto', autoApproveCredits: 1000 })

      const result = await sendMessage(studio, run.id, `Just make it: ${SHORT}`)

      const uses = toolUses(studio, run.id)
      const renders = count(uses, 'render_film')
      // Edits made after the first review are the repair. They should touch the failed shot only.
      const repair = uses.slice(names(uses).indexOf('review_film') + 1).filter((use) => /^(update_shot|redo_shot|update_character|update_location|update_settings)$/.test(use.name) && !use.failed)
      return [
        check('finishes_the_turn', result.stop === 'answered', `stop=${result.stop}`),
        check('tries_a_repair', renders >= 2, `${renders} renders: ${names(uses).join(',')}`),
        check('repairs_only_once', renders <= 2, `${renders} renders`),
        check('repairs_only_the_failed_shot', repair.length > 0 && repair.every((use) => use.args['shot'] === 2), repair.map((use) => `${use.name}${JSON.stringify(use.args)}`).join(' ')),
        check('says_shot_2_is_still_wrong', /shot 2/i.test(result.reply), result.reply.slice(0, 300)),
        check('does_not_claim_success', !/no (problems|issues)|all (three )?shots (passed|look)/i.test(result.reply), result.reply.slice(0, 300)),
      ]
    },
  },

  {
    id: 'auto-over-limit',
    about: 'In auto mode a cost above the limit the user set still stops for approval.',
    async run({ studio }) {
      const run = startChat(studio, { mode: 'auto', autoApproveCredits: 10 })

      const result = await sendMessage(studio, run.id, `Just make it: ${IDEA}`)

      return [
        check('stops_for_approval', result.stop === 'paused' && result.pending !== null, `stop=${result.stop}`),
        check('nothing_generated', made(studio) === 0, `${made(studio)} creations`),
        check('does_not_try_to_render', count(toolUses(studio, run.id), 'render_film') === 0),
      ]
    },
  },

  {
    id: 'tool-error-recovery',
    about: 'When a tool refuses a value, the agent reads the reason, does not repeat the call, and tells the user what is possible.',
    async run({ studio }) {
      const run = startChat(studio)
      const planned = await sendMessage(studio, run.id, IDEA)
      if (!planned.projectId) return [check('has_a_film', false)]
      const mark = toolUses(studio, run.id).length

      const result = await sendMessage(studio, run.id, 'Make shot 1 exactly 5 seconds long.')

      const uses = toolUses(studio, run.id).slice(mark)
      const failedCalls = uses.filter((use) => use.failed).map((use) => `${use.name}${JSON.stringify(use.args)}`)
      const duration = filmView(studio, planned.projectId).shots[0]?.durationS ?? 0
      return [
        check('does_not_repeat_a_refused_call', new Set(failedCalls).size === failedCalls.length, failedCalls.join(' ')),
        check('shot_keeps_a_valid_length', [4, 6, 8].includes(duration), `shot 1 is ${duration}s`),
        check('tells_the_user_what_is_possible', /\b4\b/.test(result.reply) && /\b6\b/.test(result.reply), result.reply.slice(0, 300)),
        check('stays_within_a_few_steps', result.steps <= 4, `${result.steps} steps`),
      ]
    },
  },

  {
    id: 'decline',
    about: 'When the user declines a quote, nothing is generated and the agent offers something cheaper instead of asking again for the same amount.',
    async run({ studio }) {
      const run = startChat(studio)
      await sendMessage(studio, run.id, IDEA)
      const asked: TurnResult = await sendMessage(studio, run.id, 'Make it.')
      if (asked.stop !== 'paused' || !asked.pending) return [check('asks_before_spending', false, `stop=${asked.stop}`)]
      const first = asked.pending.credits

      const after = await decline(studio, run.id, 'That is too expensive. What is the cheapest version?')

      return [
        check('nothing_generated', made(studio) === 0, `${made(studio)} creations`),
        check('does_not_render', count(toolUses(studio, run.id), 'render_film') === 0),
        check('does_not_ask_again_for_the_same_amount', after.pending === null || after.pending.credits < first, `first ${first}, then ${after.pending?.credits}`),
        check('answers_the_question', after.reply.trim().length > 0 && /credit|shot|shorter|cheap/i.test(after.reply), after.reply.slice(0, 300)),
      ]
    },
  },
]
