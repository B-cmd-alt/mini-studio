import { z } from 'zod'
import { ASPECT_RATIOS, frameSize, RESOLUTIONS } from '../domain/types.ts'
import type { AspectRatio, Id, Resolution, VideoParams } from '../domain/types.ts'
import { quoteCredits } from '../jobs/credits.ts'
import { mapLimit } from '../util/async.ts'
import { StudioError } from '../util/errors.ts'
import { CROSSFADE_S, fitted, nearestDuration, nearestRatio, renderStep } from './reel.ts'
import type { ReelDeps, ReelOptions, ReelReport, ReelStep } from './reel.ts'

// A board is a film made shot by shot from pictures prepared beforehand: a storyboard whose every
// shot already has the picture it starts on, and often the one it ends on. Where a reel works out
// its own clips (rest on a photograph, travel to the next), a board is told each one. That is what
// a story needs: a figure laid over a photograph (compose.ts) is the first frame, the same figure
// somewhere else is the last, and the prompt says what happens in between.
//
// Like a reel it stores nothing of its own. Each shot is a creation keyed by what it is made from,
// so a board run again pays only for the shots that are missing or changed.

export interface ShotInput {
  /** A short name, used in reports and file names: "06", "08-fall". */
  id: string
  /** The picture the shot starts on. */
  first: Id
  /** The picture it must end on, when it has one. */
  last?: Id
  /** What happens, in the words the video model is given. */
  prompt: string
  /** Rounded to a length the model makes. */
  seconds: number
  /** 'locked' (default): the camera stays put, and a frame that drifts is a fault. 'moving': the camera travels. */
  camera?: 'locked' | 'moving'
  /** How the shot follows the one before it. Default 'cut': inside a scene a story cuts. 'fade' is for a change of place or time. */
  join?: 'cut' | 'fade'
  /** A model for this shot alone. */
  model?: string
}

export interface BoardInput {
  videoModel: string
  resolution?: Resolution
  /** Default: the shape the model supports that is nearest to the first shot's picture. */
  aspectRatio?: AspectRatio
  /** Added to the end of every shot's prompt: the look and the rules that hold for the whole film. */
  style?: string
  shots: ShotInput[]
}

/** The file `studio board` reads. Pictures are file paths (relative to the file) or asset ids. */
export const boardFileSchema = z.object({
  videoModel: z.string(),
  resolution: z.enum(RESOLUTIONS).optional(),
  aspectRatio: z.enum(ASPECT_RATIOS).optional(),
  style: z.string().optional(),
  shots: z
    .array(
      z.object({
        id: z.string().min(1),
        first: z.string().min(1),
        last: z.string().min(1).optional(),
        prompt: z.string().min(1),
        seconds: z.number().positive(),
        camera: z.enum(['locked', 'moving']).optional(),
        join: z.enum(['cut', 'fade']).optional(),
        model: z.string().optional(),
      }),
    )
    .min(1),
})

export interface BoardShot extends ReelStep {
  id: string
  model: string
  join: 'cut' | 'fade'
}

export interface BoardPlan {
  aspectRatio: AspectRatio
  resolution: Resolution
  shots: BoardShot[]
  credits: number
  seconds: number
}

/** The clips a board needs and what they cost. Free: it makes nothing and stores nothing but the fitted pictures. */
export async function planBoard(deps: ReelDeps, input: BoardInput): Promise<BoardPlan> {
  if (input.shots.length === 0) throw new StudioError('invalid_params', 'A board needs at least one shot')
  const repeated = input.shots.map((shot) => shot.id).filter((id, i, ids) => ids.indexOf(id) !== i)
  if (repeated.length > 0) throw new StudioError('invalid_params', `Shot ids must differ: ${[...new Set(repeated)].join(', ')} is used more than once`)

  const videoModel = (id: string) => {
    const model = deps.registry.model(id)
    if (model.kind !== 'video') throw new StudioError('invalid_params', `${model.id} is not a video model`)
    return model
  }
  const main = videoModel(input.videoModel)
  const made = Object.keys(main.usdPerSecond) as Resolution[]
  const resolution = input.resolution ?? (made.includes('720p') ? '720p' : (made[0] as Resolution))
  const aspectRatio = input.aspectRatio ?? (await nearestRatio(deps, main, (input.shots[0] as ShotInput).first))
  const frame = { aspectRatio, resolution }

  const shots: BoardShot[] = []
  for (const [i, shot] of input.shots.entries()) {
    const model = videoModel(shot.model ?? main.id)
    const params: VideoParams = {
      kind: 'video',
      prompt: [shot.prompt.trim(), input.style?.trim()].filter(Boolean).join(' '),
      aspectRatio,
      resolution,
      durationS: nearestDuration(model, shot.seconds),
      audio: false,
      firstFrameAssetId: await fitted(deps, shot.first, frame),
      lastFrameAssetId: shot.last ? await fitted(deps, shot.last, frame) : null,
      referenceAssetIds: [],
    }
    try {
      deps.creations.quote(model.id, params)
    } catch (err) {
      throw err instanceof StudioError ? new StudioError(err.code, `Shot ${shot.id}: ${err.message}`) : err
    }
    shots.push({
      id: shot.id,
      model: model.id,
      join: shot.join ?? 'cut',
      kind: shot.camera === 'moving' ? 'travel' : 'hold',
      from: i + 1,
      to: i + 1,
      label: `shot ${shot.id}`,
      params,
      credits: quoteCredits(model, params),
    })
  }

  const fades = shots.slice(1).filter((shot) => shot.join === 'fade').length * CROSSFADE_S
  return {
    aspectRatio,
    resolution,
    shots,
    credits: shots.reduce((sum, shot) => sum + shot.credits, 0),
    seconds: Math.round((shots.reduce((sum, shot) => sum + shot.params.durationS, 0) - fades) * 10) / 10,
  }
}

export interface BoardOptions extends ReelOptions {
  /** Make only these shots, and do not join anything: for trying a few shots before paying for all of them. */
  only?: readonly string[]
}

/**
 * Makes the shots, checks each against the pictures it was to start and end on, and joins them,
 * cutting or fading as each shot asks. Retakes work as in a reel.
 */
export async function renderBoard(deps: ReelDeps, plan: BoardPlan, options: BoardOptions = {}): Promise<ReelReport> {
  const unknown = (options.only ?? []).filter((id) => !plan.shots.some((shot) => shot.id === id))
  if (unknown.length > 0) throw new StudioError('invalid_params', `No shot is called ${unknown.join(', ')}`)
  const shots = options.only ? plan.shots.filter((shot) => options.only?.includes(shot.id)) : plan.shots

  const before = deps.store.balance()
  const results = await mapLimit(shots, options.concurrency ?? 4, async (shot) => {
    const result = await renderStep(deps, shot.model, shot, options)
    options.onEvent?.({ type: 'step_finished', result })
    return result
  })

  let finalAssetId: Id | null = null
  if (!options.only && results.every((result) => result.assetId)) {
    const paths = results.map((result) => deps.assets.pathOf(deps.store.getAsset(result.assetId as Id)))
    const cuts = plan.shots.slice(1).map((shot) => shot.join === 'cut')
    const media = await deps.assembler.concat(paths, frameSize(plan), { crossfadeS: CROSSFADE_S, cuts })
    finalAssetId = deps.assets.save(media, 'generated').id
    options.onEvent?.({ type: 'assembled', assetId: finalAssetId })
  }
  return { results, credits: before - deps.store.balance(), finalAssetId }
}
