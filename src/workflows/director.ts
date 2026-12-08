import type { Store } from '../domain/store.ts'
import type { ChatModel, Usage } from '../llm/types.ts'
import { NO_TRACE } from '../obs/trace.ts'
import type { Tracer } from '../obs/trace.ts'
import { skillBody, skillSections } from '../skills.ts'
import { StudioError } from '../util/errors.ts'
import type { Registry } from '../vendors/registry.ts'
import { loadFilm } from './film.ts'
import type { Film } from './film.ts'
import { createProject, saveStoryboard, tightenStoryboard, writeScript, writeStoryboard } from './plan.ts'
import type { Brief } from './plan.ts'

export const MAX_SHOTS = 12

export interface PlanDeps {
  store: Store
  registry: Registry
  chat: ChatModel
  tracer?: Tracer
}

/**
 * Idea in, saved plan out: a project with a script, a cast, locations and a
 * storyboard. Three model calls, no credits. Rendering is a separate step that
 * needs the user's approval (see film.ts).
 */
export async function planFilm(deps: PlanDeps, brief: Brief): Promise<{ film: Film; usage: Usage }> {
  const videoModel = deps.registry.model(brief.videoModel)
  if (videoModel.kind !== 'video') throw new StudioError('invalid_params', `${videoModel.id} is not a video model`)
  if (deps.registry.model(brief.imageModel).kind !== 'image') {
    throw new StudioError('invalid_params', `${brief.imageModel} is not an image model`)
  }

  const maxShots = Math.min(brief.shots ?? MAX_SHOTS, MAX_SHOTS)
  // Sub-agents, each with its own context: the scriptwriter sees only the
  // brief, the storyboard artist sees only the finished script and the limits.
  const tracer = deps.tracer ?? NO_TRACE
  const script = await tracer.span(
    'agent',
    'scriptwriter',
    { idea: brief.idea, requirements: brief.requirements },
    () => writeScript(tracer.chat(deps.chat), brief, maxShots),
    (result) => ({ output: result.draft }),
  )
  const limits = {
    characters: script.draft.characters.map((c) => c.name),
    locations: script.draft.locations.map((l) => l.name),
    durations: videoModel.durations,
    maxShots,
  }
  const storyboard = await tracer.span(
    'agent',
    'storyboard artist',
    { title: script.draft.title, limits },
    () => writeStoryboard(tracer.chat(deps.chat), { brief, script: script.draft, limits, rules: shotRules() }),
    (result) => ({ output: result.draft }),
  )

  const edited = await tracer.span(
    'agent',
    'storyboard editor',
    { shots: storyboard.draft.shots.length },
    () => tightenStoryboard(tracer.chat(deps.chat), { draft: storyboard.draft, limits, rules: shotRules() }),
    (result) => ({ output: result.draft }),
  )

  const project = deps.store.tx(() => {
    const created = createProject(deps.store, brief, script.draft)
    saveStoryboard(deps.store, created.id, edited.draft.shots)
    return created
  })
  return {
    film: loadFilm(deps.store, project.id),
    usage: {
      inputTokens: script.usage.inputTokens + storyboard.usage.inputTokens + edited.usage.inputTokens,
      outputTokens: script.usage.outputTokens + storyboard.usage.outputTokens + edited.usage.outputTokens,
      costUsd: script.usage.costUsd + storyboard.usage.costUsd + edited.usage.costUsd,
    },
  }
}

/**
 * The storyboard artist works from the same rules the director loads on
 * demand: the "One shot" and "A film" sections of the shot-plan skill. One
 * source for the rules, so a change to the skill changes both.
 */
function shotRules(): string {
  const sections = skillSections(skillBody('shot-plan'))
  return ['One shot', 'A film']
    .flatMap((title) => (sections.has(title) ? [`${title}\n${sections.get(title)}`] : []))
    .join('\n\n')
}
