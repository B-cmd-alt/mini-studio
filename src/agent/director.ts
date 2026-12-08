import { z } from 'zod'
import { ASPECT_RATIOS, RESOLUTIONS } from '../domain/types.ts'
import type { Id } from '../domain/types.ts'
import type { Tracer } from '../obs/trace.ts'
import type { Studio } from '../studio.ts'
import { StudioError } from '../util/errors.ts'
import { planFilm } from '../workflows/director.ts'
import { addShot, editCharacter, editLocation, editProject, editShot, filmProblems, removeShot } from '../workflows/edits.ts'
import { approveFilm, loadFilm, quoteFilm, renderFilm } from '../workflows/film.ts'
import type { RenderEvent } from '../workflows/film.ts'
import { reviewShots } from './review.ts'
import type { SessionState } from './state.ts'
import { defineTool, Pause } from './tools.ts'
import type { Tool } from './tools.ts'

// The director's tools. Each is a thin wrapper over a function in workflows/
// that the CLI and the MCP server also call. The tools work on "the film of
// this chat", so the model never has to carry a project id around.

export interface DirectorEnv {
  studio: Studio
  session: SessionState
  tracer: Tracer
  onRender?: (event: RenderEvent) => void
}

const aspectRatio = z.enum(ASPECT_RATIOS)
const resolution = z.enum(RESOLUTIONS)

export function directorTools(env: DirectorEnv): Tool<any>[] {
  const { studio, session, tracer } = env

  const film = (): Id => {
    if (!session.projectId) throw new StudioError('not_found', 'There is no film in this chat yet. Call plan_shots first.')
    return session.projectId
  }

  /** What every edit reports back: what it made stale and what that costs. */
  const afterEdit = () => {
    const quote = quoteFilm(studio, film())
    return { saved: true, now_stale: quote.steps.map((step) => step.label), credits_to_update: quote.credits }
  }

  return [
    defineTool({
      name: 'plan_shots',
      description:
        'Write the script, cast, locations and storyboard for a new film from an idea. Costs no credits. ' +
        'Use it once per film; afterwards change the plan with the update tools.',
      effect: 'write',
      schema: z.object({
        idea: z.string().describe('The idea in the user’s words'),
        requirements: z.string().optional().describe('Constraints the user gave: audience, tone, length, number of scenes'),
        style: z.string().optional().describe('Visual style, if the user named one'),
        shots: z.number().int().min(1).max(12).optional().describe('How many shots, if the user said'),
        aspect_ratio: aspectRatio.optional(),
        resolution: resolution.optional(),
        audio: z.boolean().optional().describe('Generate sound with the clips'),
      }),
      async run(args) {
        const { film: planned } = await planFilm(
          { ...studio, tracer },
          {
            idea: args.idea,
            requirements: args.requirements,
            style: args.style,
            shots: args.shots,
            aspectRatio: args.aspect_ratio,
            resolution: args.resolution,
            audio: args.audio,
            mode: session.mode,
            imageModel: studio.defaults.imageModel,
            videoModel: studio.defaults.videoModel,
          },
        )
        session.projectId = planned.project.id
        session.pending = null
        const quote = quoteFilm(studio, planned.project.id)
        return {
          planned: true,
          title: planned.project.title,
          shots: planned.shots.length,
          total_seconds: quote.totalSeconds,
          credits_to_render: quote.credits,
          note: 'The full plan is in the current state.',
        }
      },
    }),

    defineTool({
      name: 'update_shot',
      description: 'Change one shot. Give only the fields that change.',
      effect: 'write',
      schema: z.object({
        shot: z.number().int().min(1).describe('The shot number'),
        description: z.string().optional().describe('What is seen and what happens'),
        camera: z.string().optional(),
        dialogue: z.string().optional(),
        duration_s: z.number().int().optional().describe('Length in seconds; must be one the video model supports'),
        location: z.string().optional().describe('Name of an existing location'),
        characters: z.array(z.string()).optional().describe('Names of the characters visible in the shot'),
      }),
      run(args) {
        editShot(studio, film(), args.shot, {
          description: args.description,
          camera: args.camera,
          dialogue: args.dialogue,
          durationS: args.duration_s,
          location: args.location,
          characters: args.characters,
        })
        return afterEdit()
      },
    }),

    defineTool({
      name: 'add_shot',
      description: 'Add a shot. Without `at` it goes at the end.',
      effect: 'write',
      schema: z.object({
        location: z.string().describe('Name of an existing location'),
        characters: z.array(z.string()).describe('Names of the characters visible in the shot'),
        description: z.string(),
        camera: z.string().optional(),
        dialogue: z.string().optional(),
        duration_s: z.number().int(),
        at: z.number().int().min(1).optional().describe('Position of the new shot'),
      }),
      run(args) {
        addShot(
          studio,
          film(),
          {
            location: args.location,
            characters: args.characters,
            description: args.description,
            camera: args.camera,
            dialogue: args.dialogue,
            durationS: args.duration_s,
          },
          args.at,
        )
        return afterEdit()
      },
    }),

    defineTool({
      name: 'remove_shot',
      description: 'Remove a shot. Later shots move up one number.',
      effect: 'write',
      schema: z.object({ shot: z.number().int().min(1) }),
      run(args) {
        removeShot(studio, film(), args.shot)
        return afterEdit()
      },
    }),

    defineTool({
      name: 'update_character',
      description: 'Change how a character looks. Every shot with that character becomes stale.',
      effect: 'write',
      schema: z.object({ name: z.string(), description: z.string().describe('Appearance only') }),
      run(args) {
        editCharacter(studio, film(), args.name, { description: args.description })
        return afterEdit()
      },
    }),

    defineTool({
      name: 'update_location',
      description: 'Change how a location looks. Every shot set there becomes stale.',
      effect: 'write',
      schema: z.object({ name: z.string(), description: z.string() }),
      run(args) {
        editLocation(studio, film(), args.name, { description: args.description })
        return afterEdit()
      },
    }),

    defineTool({
      name: 'update_settings',
      description: 'Change settings that apply to the whole film. Changing the style or a model makes everything stale.',
      effect: 'write',
      schema: z.object({
        title: z.string().optional(),
        style: z.string().optional(),
        aspect_ratio: aspectRatio.optional(),
        resolution: resolution.optional(),
        audio: z.boolean().optional(),
        image_model: z.string().optional().describe('A model id from list_models'),
        video_model: z.string().optional().describe('A model id from list_models'),
      }),
      run(args) {
        editProject(studio, film(), {
          title: args.title,
          style: args.style,
          aspectRatio: args.aspect_ratio,
          resolution: args.resolution,
          audio: args.audio,
          imageModel: args.image_model,
          videoModel: args.video_model,
        })
        return afterEdit()
      },
    }),

    defineTool({
      name: 'redo_shot',
      description:
        'Mark a shot to be generated again without changing its description, for when the result came out wrong by chance. ' +
        '"picture" redoes the key picture and the clip; "clip" keeps the picture and redoes only the clip.',
      effect: 'write',
      schema: z.object({ shot: z.number().int().min(1), part: z.enum(['picture', 'clip']) }),
      run(args) {
        const shot = loadFilm(studio.store, film()).shots.find((s) => s.idx === args.shot)
        if (!shot) throw new StudioError('not_found', `There is no shot ${args.shot}`)
        // Forgetting the stored hash is what makes the step stale.
        studio.store.updateShot(shot.id, args.part === 'picture' ? { keyframeHash: null, clipHash: null } : { clipHash: null })
        return afterEdit()
      },
    }),

    defineTool({
      name: 'list_models',
      description: 'The image and video models that can be used, with their limits and prices.',
      effect: 'read',
      schema: z.object({}),
      run() {
        return studio.registry.listModels().map((model) =>
          model.kind === 'image'
            ? { id: model.id, kind: model.kind, usd_per_image: model.usdPerImage }
            : { id: model.id, kind: model.kind, durations_s: model.durations, usd_per_second: model.usdPerSecond, audio: model.audio },
        )
      },
    }),

    defineTool({
      name: 'get_quote',
      description: 'What rendering would cost right now, step by step. Costs nothing.',
      effect: 'read',
      schema: z.object({}),
      run() {
        const quote = quoteFilm(studio, film())
        return {
          steps: quote.steps.map((step) => ({ step: step.label, credits: step.credits })),
          credits: quote.credits,
          approved: quote.approved,
          balance: studio.credits.balance(),
        }
      },
    }),

    defineTool({
      name: 'request_approval',
      description:
        'Show the user the cost of rendering what is not up to date and wait for their answer. ' +
        'Call this before render_film. If it says the user is being asked, stop and wait for their reply.',
      effect: 'write',
      schema: z.object({}),
      run() {
        const projectId = film()
        const problems = filmProblems(studio, projectId)
        if (problems.length > 0) {
          throw new StudioError('invalid_params', `The plan cannot be rendered yet: ${problems.join('; ')}`)
        }
        const quote = quoteFilm(studio, projectId)
        if (quote.steps.length === 0) return { status: 'nothing_to_render' }
        if (quote.approved) return { status: 'approved', credits: quote.credits }

        const balance = studio.credits.balance()
        if (quote.credits > balance) {
          throw new StudioError(
            'insufficient_credits',
            `This needs ${quote.credits} credits and the balance is ${balance}. Tell the user: they can shorten the film or add credits.`,
          )
        }
        // The decision is made here, in code, from what the user set. The model only learns the outcome.
        if (session.mode === 'auto' && quote.spent + quote.credits <= session.autoApproveCredits) {
          approveFilm(studio, projectId)
          return { status: 'approved', credits: quote.credits, note: 'Within the limit the user set for this chat.' }
        }
        session.pending = {
          credits: quote.credits,
          steps: quote.steps.map((step) => step.label),
          totalSeconds: quote.totalSeconds,
        }
        return new Pause({ status: 'waiting_for_user', credits: quote.credits, note: 'The user is being shown the quote. Stop here.' })
      },
    }),

    defineTool({
      name: 'render_film',
      description:
        'Generate everything that is not up to date (reference pictures, key pictures, clips) and join the final cut. ' +
        'Spends credits, so it only works after the user approved the quote. Takes a few minutes.',
      effect: 'spend',
      schema: z.object({}),
      async run() {
        const report = await renderFilm(studio, film(), { onEvent: env.onRender })
        return {
          complete: report.complete,
          done: report.results.filter((result) => result.status === 'done').length,
          not_done: report.results
            .filter((result) => result.status !== 'done')
            .map((result) => ({ step: result.step.label, status: result.status, reason: result.error })),
          credits_charged: report.credits,
          final_cut: report.finalAssetId ? 'ready' : 'not made',
        }
      },
    }),

    defineTool({
      name: 'review_film',
      description:
        'Have a reviewer look at the rendered shots and say whether each shows what its storyboard entry describes. ' +
        'Costs no credits. Without `shots` it reviews all of them.',
      effect: 'read',
      schema: z.object({ shots: z.array(z.number().int().min(1)).optional() }),
      async run(args) {
        const reviews = await reviewShots({ ...studio, tracer }, film(), args.shots)
        if (reviews.length === 0) return { reviewed: 0, note: 'No shot has been rendered yet.' }
        // The count is kept here, not left to the model: a shot gets one repair, then it is reported as it is.
        const failed = (session.failedReviews ??= {})
        const shots = reviews.map((review) => {
          if (review.matches) return { ...review, repair: 'not needed' }
          const times = (failed[review.shot] = (failed[review.shot] ?? 0) + 1)
          return { ...review, repair: times === 1 ? 'allowed, once' : 'already tried: leave this shot and report it as still wrong' }
        })
        const spent = shots.filter((shot) => shot.repair.startsWith('already')).map((shot) => shot.shot)
        return {
          reviewed: reviews.length,
          shots,
          ...(spent.length > 0
            ? { note: `Shot ${spent.join(', ')} failed again after its repair. Do not edit or render it again. Report it and finish.` }
            : {}),
        }
      },
    }),

    defineTool({
      name: 'remember',
      description:
        'Save a fact for later. Scope "user" is for lasting preferences and is seen in every future chat. ' +
        'Scope "project" is for decisions about this film.',
      effect: 'write',
      schema: z.object({
        scope: z.enum(['user', 'project']),
        key: z.string().describe('A short label, e.g. "format" or "avoid"'),
        value: z.string(),
      }),
      run(args) {
        studio.store.setMemory(args.scope, args.scope === 'user' ? 'user' : film(), args.key, args.value)
        return { saved: true }
      },
    }),

    defineTool({
      name: 'forget',
      description: 'Remove a saved fact.',
      effect: 'write',
      schema: z.object({ scope: z.enum(['user', 'project']), key: z.string() }),
      run(args) {
        const removed = studio.store.deleteMemory(args.scope, args.scope === 'user' ? 'user' : film(), args.key)
        return { removed }
      },
    }),
  ]
}
