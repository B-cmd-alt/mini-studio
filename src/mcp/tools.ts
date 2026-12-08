import { z } from 'zod'
import { reviewShots } from '../agent/review.ts'
import { defineTool } from '../agent/tools.ts'
import type { Tool } from '../agent/tools.ts'
import type { Media } from '../domain/assets.ts'
import { ASPECT_RATIOS, RESOLUTIONS } from '../domain/types.ts'
import type { Creation, GenerationParams, Id } from '../domain/types.ts'
import { isFinal } from '../jobs/status.ts'
import type { Studio } from '../studio.ts'
import { StudioError } from '../util/errors.ts'
import { creationView, filmView } from '../views.ts'
import { planFilm } from '../workflows/director.ts'
import { addShot, editCharacter, editLocation, editProject, editShot, removeShot } from '../workflows/edits.ts'
import { approveFilm, quoteFilm, renderFilm } from '../workflows/film.ts'
import type { RenderReport } from '../workflows/film.ts'
import { clipProblems } from '../workflows/measure.ts'

// The studio as MCP tools, for an outside agent such as Claude Code. They cover:
// generate images and video, plan a multi-shot video (preview first, or plan and
// render), find models, track results, upload references, check credits,
// organize projects. Each wraps the same function the CLI command and the
// director's tool call.

/** A result that also carries pictures for the calling model to look at. */
export class WithImages {
  readonly value: unknown
  readonly images: Media[]
  constructor(value: unknown, images: Media[]) {
    this.value = value
    this.images = images
  }
}

const aspectRatio = z.enum(ASPECT_RATIOS)
const resolution = z.enum(RESOLUTIONS)
const VIEWABLE = new Set(['image/png', 'image/jpeg', 'image/webp'])
const MAX_INLINE_BYTES = 1_500_000

const projectId = z.string().describe('The film id, e.g. prj_ab12cd34ef56')
const waitSeconds = z
  .number()
  .int()
  .min(0)
  .max(240)
  .optional()
  .describe('How long to wait for the result before returning. If it is not done by then, the id is returned to check later.')

export function studioTools(studio: Studio): Tool<any>[] {
  // Renders in flight, by film. A render outlives the tool call that started
  // it, so a second call for the same film waits on the same render.
  const renders = new Map<Id, Promise<RenderReport>>()

  /** Waits for a creation up to `seconds`. Not finishing in time is not an error. */
  const settle = async (creation: Creation, seconds: number) => {
    let current = await studio.creations.advance(creation.id)
    try {
      if (seconds > 0 && !isFinal(current.status)) current = await studio.creations.wait(creation.id, { timeoutMs: seconds * 1000 })
    } catch (err) {
      if (!(err instanceof StudioError && err.code === 'timeout')) throw err
      current = studio.store.getCreation(creation.id)
    }
    const view = creationView(studio, current)
    const note = isFinal(current.status) ? undefined : 'Still running. Call wait_creation with this id.'
    return withPicture({ ...view, note }, current.assetId)
  }

  /** Adds the picture itself to a result when it is an image a model can look at. */
  const withPicture = (value: unknown, assetId: Id | null) => {
    if (!assetId) return value
    const asset = studio.store.getAsset(assetId)
    if (!VIEWABLE.has(asset.mime) || asset.bytes > MAX_INLINE_BYTES) return value
    return new WithImages(value, [studio.assets.read(assetId)])
  }

  const renderSummary = (report: RenderReport) => ({
    status: report.complete ? 'complete' : 'incomplete',
    done: report.results.filter((result) => result.status === 'done').length,
    not_done: report.results
      .filter((result) => result.status !== 'done')
      .map((result) => ({ step: result.step.label, status: result.status, reason: result.error })),
    credits_charged: report.credits,
    final: report.finalAssetId ? studio.assets.pathOf(studio.store.getAsset(report.finalAssetId)) : null,
  })

  const afterEdit = (id: Id) => {
    const quote = quoteFilm(studio, id)
    return { saved: true, now_stale: quote.steps.map((step) => step.label), credits_to_update: quote.credits }
  }

  return [
    // ---- account and models -------------------------------------------------
    defineTool({
      name: 'get_account',
      description: 'Credit balance, which vendor is active, and the last ledger entries.',
      effect: 'read',
      schema: z.object({}),
      run: () => ({
        balance: studio.credits.balance(),
        vendor: studio.vendor,
        planner: studio.chat.id,
        default_models: studio.defaults,
        ledger: studio.store.listLedger(10),
      }),
    }),

    defineTool({
      name: 'list_models',
      description: 'The image and video models that can be used, with what each accepts and what it costs.',
      effect: 'read',
      schema: z.object({ kind: z.enum(['image', 'video']).optional() }),
      run: (args) => studio.registry.listModels(args.kind),
    }),

    defineTool({
      name: 'get_model_cost',
      description: 'The price of one request in credits, without making it. Never spends credits.',
      effect: 'read',
      schema: z.object({
        model: z.string(),
        duration_s: z.number().int().optional(),
        resolution: resolution.optional(),
        aspect_ratio: aspectRatio.optional(),
        audio: z.boolean().optional(),
      }),
      run(args) {
        const model = studio.registry.model(args.model)
        const params: GenerationParams =
          model.kind === 'image'
            ? { kind: 'image', prompt: '-', aspectRatio: args.aspect_ratio ?? '16:9', referenceAssetIds: [] }
            : {
                kind: 'video',
                prompt: '-',
                aspectRatio: args.aspect_ratio ?? '16:9',
                resolution: args.resolution ?? '720p',
                durationS: args.duration_s ?? model.durations[0] ?? 4,
                audio: args.audio ?? false,
                firstFrameAssetId: null,
                referenceAssetIds: [],
              }
        return studio.creations.quote(model.id, params)
      },
    }),

    // ---- single generations ---------------------------------------------------
    defineTool({
      name: 'generate_image',
      description: 'Generate one image. Spends credits: the amount get_model_cost reports for the model.',
      effect: 'spend',
      schema: z.object({
        prompt: z.string(),
        model: z.string().describe('An image model id from list_models'),
        aspect_ratio: aspectRatio.optional(),
        reference_asset_ids: z.array(z.string()).optional().describe('Images to keep the result consistent with'),
        transparent: z.boolean().optional().describe('Leave the background clear. Only models that list it can.'),
        project_id: z.string().optional(),
        wait_seconds: waitSeconds,
      }),
      run(args) {
        const creation = studio.creations.create({
          modelId: args.model,
          projectId: args.project_id,
          params: {
            kind: 'image',
            prompt: args.prompt,
            aspectRatio: args.aspect_ratio ?? '16:9',
            referenceAssetIds: args.reference_asset_ids ?? [],
            ...(args.transparent ? { transparent: true } : {}),
          },
        })
        return settle(creation, args.wait_seconds ?? 50)
      },
    }),

    defineTool({
      name: 'generate_video',
      description:
        'Generate one video clip, optionally starting from an image and ending on another. Spends credits. ' +
        'A clip takes about a minute; if it is not done within wait_seconds the id is returned to check with wait_creation.',
      effect: 'spend',
      schema: z.object({
        prompt: z.string(),
        model: z.string().describe('A video model id from list_models'),
        duration_s: z.number().int().optional().describe('Must be a length the model supports'),
        aspect_ratio: aspectRatio.optional(),
        resolution: resolution.optional(),
        audio: z.boolean().optional(),
        first_frame_asset_id: z.string().optional().describe('An image asset the clip starts from'),
        last_frame_asset_id: z
          .string()
          .optional()
          .describe('An image asset the clip ends on, for a move from one picture to another. Needs first_frame_asset_id and a model with "lastFrame"'),
        project_id: z.string().optional(),
        wait_seconds: waitSeconds,
      }),
      run(args) {
        const creation = studio.creations.create({
          modelId: args.model,
          projectId: args.project_id,
          params: {
            kind: 'video',
            prompt: args.prompt,
            aspectRatio: args.aspect_ratio ?? '16:9',
            resolution: args.resolution ?? '720p',
            durationS: args.duration_s ?? 4,
            audio: args.audio ?? false,
            firstFrameAssetId: args.first_frame_asset_id ?? null,
            lastFrameAssetId: args.last_frame_asset_id ?? null,
            referenceAssetIds: [],
          },
        })
        return settle(creation, args.wait_seconds ?? 50)
      },
    }),

    defineTool({
      name: 'get_creation',
      description: 'The status and result of one generation.',
      effect: 'read',
      schema: z.object({ id: z.string() }),
      run: (args) => {
        const creation = studio.store.getCreation(args.id)
        return withPicture(creationView(studio, creation), creation.assetId)
      },
    }),

    defineTool({
      name: 'wait_creation',
      description: 'Wait for a generation that was still running, up to wait_seconds.',
      effect: 'read',
      schema: z.object({ id: z.string(), wait_seconds: waitSeconds }),
      run: (args) => settle(studio.store.getCreation(args.id), args.wait_seconds ?? 50),
    }),

    defineTool({
      name: 'list_creations',
      description: 'Recent generations, newest first.',
      effect: 'read',
      schema: z.object({ type: z.enum(['image', 'video']).optional(), limit: z.number().int().min(1).max(100).optional() }),
      run: (args) =>
        studio.store.listCreations({ kind: args.type, limit: args.limit ?? 20 }).map((creation) => creationView(studio, creation)),
    }),

    defineTool({
      name: 'check_clip',
      description:
        'Measure a finished video clip, without a model: does it start on its first picture and end on its last, does anything ' +
        'move, did a camera that was to hold still drift, is there a cut. Returns the numbers and the problems in words. ' +
        'Use it after generate_video with a first or last frame, before showing the clip to the user. Free.',
      effect: 'read',
      schema: z.object({
        asset_id: z.string().describe('The video asset to measure'),
        first_frame_asset_id: z.string().optional().describe('The image the clip was to start on'),
        last_frame_asset_id: z.string().optional().describe('The image the clip was to end on'),
        kind: z.enum(['hold', 'travel']).optional().describe('hold: the camera was to stay put. travel: it was to move from one picture to another'),
      }),
      async run(args) {
        if (!studio.measureClip) throw new StudioError('config', 'ffmpeg is needed to measure a clip, and it is not installed')
        const pathOf = (id: string | undefined) => (id ? studio.assets.pathOf(studio.store.getAsset(id)) : undefined)
        const expect = { first: pathOf(args.first_frame_asset_id), last: pathOf(args.last_frame_asset_id), kind: args.kind }
        const measure = await studio.measureClip(pathOf(args.asset_id) as string, expect)
        return { ...measure, problems: clipProblems(measure, expect) }
      },
    }),

    defineTool({
      name: 'upload_file',
      description: 'Add an image or video file from disk as a reference asset. Returns its asset id.',
      effect: 'write',
      schema: z.object({ path: z.string().describe('Path of the file on the machine the studio runs on') }),
      run: (args) => studio.assets.importFile(args.path),
    }),

    defineTool({
      name: 'view_asset',
      description: 'Look at an image asset, e.g. a key picture or a character reference.',
      effect: 'read',
      schema: z.object({ asset_id: z.string() }),
      run(args) {
        const asset = studio.store.getAsset(args.asset_id)
        return withPicture({ ...asset, file: studio.assets.pathOf(asset) }, asset.id)
      },
    }),

    // ---- films ----------------------------------------------------------------
    defineTool({
      name: 'list_projects',
      description: 'The films that exist, newest first.',
      effect: 'read',
      schema: z.object({}),
      run: () =>
        studio.store.listProjects().map((project) => ({
          id: project.id,
          title: project.title,
          shots: studio.store.listShots(project.id).length,
          spent_credits: studio.store.projectSpend(project.id),
          has_final_cut: project.finalAssetId !== null,
        })),
    }),

    defineTool({
      name: 'plan_shots',
      description:
        'Turn an idea into a shot plan: script, characters, locations and a storyboard. Costs no credits. ' +
        'Returns the plan and what rendering it would cost. Show it to the user before rendering.',
      effect: 'write',
      schema: z.object({
        idea: z.string(),
        requirements: z.string().optional().describe('Audience, tone, length, number of scenes'),
        style: z.string().optional().describe('Visual style to hold to'),
        shots: z.number().int().min(1).max(12).optional(),
        aspect_ratio: aspectRatio.optional(),
        resolution: resolution.optional(),
        audio: z.boolean().optional(),
        image_model: z.string().optional(),
        video_model: z.string().optional(),
      }),
      async run(args) {
        const { film } = await planFilm(studio, {
          idea: args.idea,
          requirements: args.requirements,
          style: args.style,
          shots: args.shots,
          aspectRatio: args.aspect_ratio,
          resolution: args.resolution,
          audio: args.audio,
          imageModel: args.image_model ?? studio.defaults.imageModel,
          videoModel: args.video_model ?? studio.defaults.videoModel,
        })
        return filmView(studio, film.project.id)
      },
    }),

    defineTool({
      name: 'get_film',
      description:
        'A film as it stands: script, cast, every shot and whether its picture and clip are missing, stale or ready, ' +
        'what updating would cost, and the final cut.',
      effect: 'read',
      schema: z.object({ project_id: projectId }),
      run: (args) => ({ ...filmView(studio, args.project_id), rendering: renders.has(args.project_id) }),
    }),

    defineTool({
      name: 'update_shot',
      description: 'Change one shot. Give only the fields that change. Reports what the change made stale.',
      effect: 'write',
      schema: z.object({
        project_id: projectId,
        shot: z.number().int().min(1),
        description: z.string().optional(),
        camera: z.string().optional(),
        dialogue: z.string().optional(),
        duration_s: z.number().int().optional(),
        location: z.string().optional(),
        characters: z.array(z.string()).optional(),
      }),
      run(args) {
        editShot(studio, args.project_id, args.shot, {
          description: args.description,
          camera: args.camera,
          dialogue: args.dialogue,
          durationS: args.duration_s,
          location: args.location,
          characters: args.characters,
        })
        return afterEdit(args.project_id)
      },
    }),

    defineTool({
      name: 'add_shot',
      description: 'Add a shot at position `at`, or at the end.',
      effect: 'write',
      schema: z.object({
        project_id: projectId,
        location: z.string(),
        characters: z.array(z.string()),
        description: z.string(),
        camera: z.string().optional(),
        dialogue: z.string().optional(),
        duration_s: z.number().int(),
        at: z.number().int().min(1).optional(),
      }),
      run(args) {
        addShot(
          studio,
          args.project_id,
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
        return afterEdit(args.project_id)
      },
    }),

    defineTool({
      name: 'remove_shot',
      description: 'Remove a shot. Later shots move up one number.',
      effect: 'write',
      schema: z.object({ project_id: projectId, shot: z.number().int().min(1) }),
      run(args) {
        removeShot(studio, args.project_id, args.shot)
        return afterEdit(args.project_id)
      },
    }),

    defineTool({
      name: 'update_character',
      description: 'Change how a character looks. Every shot with that character becomes stale.',
      effect: 'write',
      schema: z.object({ project_id: projectId, name: z.string(), description: z.string() }),
      run(args) {
        editCharacter(studio, args.project_id, args.name, { description: args.description })
        return afterEdit(args.project_id)
      },
    }),

    defineTool({
      name: 'update_location',
      description: 'Change how a location looks. Every shot set there becomes stale.',
      effect: 'write',
      schema: z.object({ project_id: projectId, name: z.string(), description: z.string() }),
      run(args) {
        editLocation(studio, args.project_id, args.name, { description: args.description })
        return afterEdit(args.project_id)
      },
    }),

    defineTool({
      name: 'update_film_settings',
      description: 'Change the title, style, format or models of a film. A new style or model makes everything stale.',
      effect: 'write',
      schema: z.object({
        project_id: projectId,
        title: z.string().optional(),
        style: z.string().optional(),
        aspect_ratio: aspectRatio.optional(),
        resolution: resolution.optional(),
        audio: z.boolean().optional(),
        image_model: z.string().optional(),
        video_model: z.string().optional(),
      }),
      run(args) {
        editProject(studio, args.project_id, {
          title: args.title,
          style: args.style,
          aspectRatio: args.aspect_ratio,
          resolution: args.resolution,
          audio: args.audio,
          imageModel: args.image_model,
          videoModel: args.video_model,
        })
        return afterEdit(args.project_id)
      },
    }),

    defineTool({
      name: 'quote_film',
      description: 'What rendering a film would cost right now, step by step. Costs nothing.',
      effect: 'read',
      schema: z.object({ project_id: projectId }),
      run(args) {
        const quote = quoteFilm(studio, args.project_id)
        return {
          steps: quote.steps.map((step) => ({ step: step.label, model: step.modelId, credits: step.credits })),
          credits: quote.credits,
          total_seconds: quote.totalSeconds,
          balance: studio.credits.balance(),
        }
      },
    }),

    defineTool({
      name: 'render_film',
      description:
        'Generate everything in a film that is not up to date and join the final cut. Spends credits. ' +
        'max_credits is the amount the user agreed to after seeing the quote: get it from quote_film, show it to the ' +
        'user, and only then call this. A render takes a few minutes; if it is not done within wait_seconds, call ' +
        'this again (it waits on the same render) or follow it with get_film.',
      effect: 'spend',
      schema: z.object({
        project_id: projectId,
        max_credits: z.number().int().min(0).optional().describe('The most this render may cost. Required unless a render is already running.'),
        wait_seconds: waitSeconds,
      }),
      async run(args) {
        const id = args.project_id
        let render = renders.get(id)
        if (!render) {
          const quote = quoteFilm(studio, id)
          if (quote.steps.length === 0) return { status: 'up_to_date', final: filmView(studio, id).final }
          if (!quote.approved) {
            if (args.max_credits === undefined || quote.credits > args.max_credits) {
              throw new StudioError(
                'not_approved',
                `Rendering costs ${quote.credits} credits. Show that to the user. When they agree, call render_film with max_credits: ${quote.credits}.`,
              )
            }
            // The caller passed on the user's agreement; record it as the film's budget.
            approveFilm(studio, id)
          }
          render = renderFilm(studio, id).finally(() => renders.delete(id))
          renders.set(id, render)
          // The render goes on after this call returns; a failure is reported by the call that awaits it.
          render.catch(() => {})
        }
        const waitMs = (args.wait_seconds ?? 45) * 1000
        const report = await Promise.race([render, new Promise<null>((resolve) => setTimeout(() => resolve(null), waitMs))])
        if (report) return renderSummary(report)
        const view = filmView(studio, id)
        return {
          status: 'rendering',
          still_to_do: view.stale,
          note: 'Call render_film again to keep waiting, or get_film to see progress.',
        }
      },
    }),

    defineTool({
      name: 'review_film',
      description:
        'Have a reviewer look at the rendered shots and say whether each shows what its storyboard entry describes. ' +
        'Costs no credits. Without `shots` it reviews all rendered shots.',
      effect: 'read',
      schema: z.object({ project_id: projectId, shots: z.array(z.number().int().min(1)).optional() }),
      async run(args) {
        const reviews = await reviewShots(studio, args.project_id, args.shots)
        return { reviewed: reviews.length, shots: reviews }
      },
    }),
  ]
}
