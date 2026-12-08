import { z } from 'zod'
import type { Media } from '../domain/assets.ts'
import { frameSize } from '../domain/types.ts'
import type { AspectRatio, Creation, Id, Resolution, VideoParams } from '../domain/types.ts'
import type { WaitOptions } from '../jobs/creations.ts'
import { quoteCredits } from '../jobs/credits.ts'
import { completeStructured } from '../llm/structured.ts'
import type { ChatModel, ContentPart } from '../llm/types.ts'
import { mapLimit } from '../util/async.ts'
import { StudioError } from '../util/errors.ts'
import { hashOf } from '../util/ids.ts'
import type { VideoModel } from '../vendors/types.ts'
import type { FilmDeps } from './film.ts'
import { clipProblems } from './measure.ts'
import type { ClipExpectation, ClipMeasure } from './measure.ts'

// A reel is a film made from the user's own photographs instead of from a
// script: it rests on each photograph while only what would naturally move in
// it moves (a "hold"), then travels to the next in one camera move that starts
// on one photograph and ends on the other (a "travel"). Joined with short
// fades, the whole thing plays as one take.
//
// Nothing here is stored in tables of its own. Each clip is an ordinary
// creation whose idempotency key is the hash of what it is made from, so
// running the same reel again finds the clips already paid for and only makes
// what is missing or changed.

export const CROSSFADE_S = 0.4

export interface ReelInput {
  /** Image assets, in playing order. */
  photos: Id[]
  videoModel: string
  resolution?: Resolution
  /** Default: the shape the model supports that is nearest to the first photograph. */
  aspectRatio?: AspectRatio
  /** Seconds resting on each photograph; 0 leaves the holds out. Rounded to a length the model makes. */
  holdS?: number
  /** Seconds travelling from one photograph to the next. Rounded to a length the model makes. */
  travelS?: number
  /** For each photograph, what moves in it while the camera rests. From `describeReel`, or written by hand. */
  holds?: readonly (string | undefined)[]
  /** For each photograph but the last, how the camera gets from it to the next one. */
  travels?: readonly (string | undefined)[]
}

export interface ReelStep {
  kind: 'hold' | 'travel'
  /** 1-based position of the photograph it starts on, and of the one it ends on (the same one for a hold). */
  from: number
  to: number
  label: string
  params: VideoParams
  credits: number
}

export interface ReelPlan {
  videoModel: string
  aspectRatio: AspectRatio
  resolution: Resolution
  steps: ReelStep[]
  credits: number
  seconds: number
}

export interface ReelDeps extends FilmDeps {
  /** Cuts a picture to the frame. Without it (no ffmpeg) photographs are sent as they are. */
  fitPicture?: (picturePath: string, frame: { width: number; height: number }) => Promise<Media>
  sizeOf?: (path: string) => Promise<{ width: number; height: number }>
  /** Reads a finished clip. Without it clips are not checked. */
  measureClip?: (clipPath: string, expect: ClipExpectation) => Promise<ClipMeasure>
}

// ---- prompts ------------------------------------------------------------------
// What these say was learned on real photographs (evals/photo-bench.md): a hold
// has to name the camera as locked and say what must not change, or the model
// invents a camera move; a travel has to pass something physical in front of
// the lens, or the model dissolves one picture into the other.

const HOLD_FRAME = 'Static locked-off shot, the camera does not move at all.'
const HOLD_REST = 'Everything else stays exactly as in the picture. Natural light, documentary realism. No people, no text, nothing new appears.'
const HOLD_DEFAULT = 'Only what would naturally move in this scene moves, gently: air, mist, water, leaves, light.'

const TRAVEL_FRAME = 'One continuous unbroken camera move with no cuts, from the first picture to the last.'
const TRAVEL_REST = 'No dissolve and no double exposure. The camera settles to a stop exactly on the last picture. Slow and smooth, photoreal. No people, no text.'
const TRAVEL_DEFAULT =
  'The camera travels through the space between the two places, and something physical passes close to the lens on the way ' +
  '(mist, foliage, a dark edge), so the second place is revealed from behind it.'

export const holdPrompt = (moves?: string): string => `${HOLD_FRAME} ${moves?.trim() || HOLD_DEFAULT} ${HOLD_REST}`
export const travelPrompt = (path?: string): string => `${TRAVEL_FRAME} ${path?.trim() || TRAVEL_DEFAULT} ${TRAVEL_REST}`

const descriptionSchema = z.object({
  holds: z.array(z.string()).describe('One entry per photograph, in order: what moves in it while the camera stays still'),
  travels: z.array(z.string()).describe('One entry per pair of neighbouring photographs, in order: how the camera gets from the first to the second'),
})

const DESCRIBE =
  'You prepare a short film made from a set of photographs, shown to you in playing order. A video model will animate ' +
  'each photograph on its own with a locked camera, and will make one camera move from each photograph to the next. ' +
  'Write what it needs, in plain concrete English.\n\n' +
  'holds, one per photograph: one or two sentences naming the things in THIS photograph that would move in a light ' +
  'breeze or in passing weather, and how (mist drifting left to right, leaves trembling, water running). End with the ' +
  'main solid subject, written as "<the subject> stays perfectly still and unchanged." Never move the camera. Never ' +
  'add anything that is not in the photograph.\n\n' +
  'travels, one per neighbouring pair: two or three sentences describing a single physical camera path from the first ' +
  'place to the second, as a camera operator would fly it: which way it moves, what it passes, and what it ends on, ' +
  'described from the second photograph. Somewhere on the way something physical must fill or cross the frame close to ' +
  'the lens (cloud, leaves, a rock edge, a wall), and the second place is revealed from behind it. Do not write ' +
  '"fade", "dissolve", "transition", "morph" or anything about light or colour changing: the model turns those into a ' +
  'cross-fade.'

/** Looks at the photographs and writes what moves in each and how to get from each to the next. One model call, no credits. */
export async function describeReel(chat: ChatModel, photos: Media[]): Promise<{ holds: string[]; travels: string[] }> {
  const content: ContentPart[] = photos.flatMap((media, i): ContentPart[] => [
    { type: 'text', text: `Photograph ${i + 1} of ${photos.length}:` },
    { type: 'image', media },
  ])
  const { value } = await completeStructured(chat, 'reel_description', descriptionSchema, [
    { role: 'system', content: DESCRIBE },
    { role: 'user', content },
  ])
  if (value.holds.length !== photos.length || value.travels.length !== photos.length - 1) {
    throw new StudioError(
      'vendor_error',
      `${chat.id} described ${value.holds.length} holds and ${value.travels.length} travels for ${photos.length} photographs`,
    )
  }
  return value
}

// ---- plan -----------------------------------------------------------------------

/** The clips a reel needs and what they cost. Free: it makes nothing and stores nothing but the fitted photographs. */
export async function planReel(deps: ReelDeps, input: ReelInput): Promise<ReelPlan> {
  const model = deps.registry.model(input.videoModel)
  if (model.kind !== 'video') throw new StudioError('invalid_params', `${model.id} is not a video model`)
  if (input.photos.length === 0) throw new StudioError('invalid_params', 'A reel needs at least one photograph')
  if (!model.firstFrame) throw new StudioError('invalid_params', `${model.id} cannot start a clip from a picture`)
  if (input.photos.length > 1 && !model.lastFrame) {
    throw new StudioError(
      'invalid_params',
      `${model.id} cannot end a clip on a picture, so it cannot travel from one photograph to the next. ` +
        `Models that can: ${modelsThatTravel(deps).join(', ')}`,
    )
  }
  const made = Object.keys(model.usdPerSecond) as Resolution[]
  const resolution = input.resolution ?? (made.includes('720p') ? '720p' : (made[0] as Resolution))
  const aspectRatio = input.aspectRatio ?? (await nearestRatio(deps, model, input.photos[0] as Id))
  const holdS = input.holdS === 0 ? 0 : nearestDuration(model, input.holdS ?? 5)
  const travelS = nearestDuration(model, input.travelS ?? 6)
  const frames = await Promise.all(input.photos.map((photo) => fitted(deps, photo, { aspectRatio, resolution })))

  const steps: ReelStep[] = []
  const add = (kind: ReelStep['kind'], from: number, to: number, prompt: string, durationS: number) => {
    const params: VideoParams = {
      kind: 'video',
      prompt,
      aspectRatio,
      resolution,
      durationS,
      audio: false,
      firstFrameAssetId: frames[from] as Id,
      lastFrameAssetId: kind === 'travel' ? (frames[to] as Id) : null,
      referenceAssetIds: [],
    }
    deps.creations.quote(model.id, params)
    const label = kind === 'hold' ? `hold on photograph ${from + 1}` : `travel from photograph ${from + 1} to ${to + 1}`
    steps.push({ kind, from: from + 1, to: to + 1, label, params, credits: quoteCredits(model, params) })
  }
  input.photos.forEach((_, i) => {
    if (holdS > 0) add('hold', i, i, holdPrompt(input.holds?.[i]), holdS)
    if (i < input.photos.length - 1) add('travel', i, i + 1, travelPrompt(input.travels?.[i]), travelS)
  })
  if (steps.length === 0) throw new StudioError('invalid_params', 'One photograph with no hold leaves nothing to make')

  const fades = (steps.length - 1) * CROSSFADE_S
  return {
    videoModel: model.id,
    aspectRatio,
    resolution,
    steps,
    credits: steps.reduce((sum, step) => sum + step.credits, 0),
    seconds: Math.round((steps.reduce((sum, step) => sum + step.params.durationS, 0) - fades) * 10) / 10,
  }
}

// ---- render ---------------------------------------------------------------------

export interface ReelStepResult {
  step: ReelStep
  status: 'done' | 'failed'
  creationId: Id
  assetId: Id | null
  /** How many takes were made for this step in this run. Zero when an earlier run's clip was used. */
  takes: number
  /** What the measurements found wrong with the clip that was kept. Empty when nothing, or when clips are not checked. */
  problems: string[]
  measure: ClipMeasure | null
  error: string | null
}

export interface ReelReport {
  results: ReelStepResult[]
  /** Credits charged in this run. */
  credits: number
  finalAssetId: Id | null
}

export type ReelEvent = { type: 'step_finished'; result: ReelStepResult } | { type: 'assembled'; assetId: Id }

export interface ReelOptions extends WaitOptions {
  /** Extra takes allowed for a clip the measurements find something wrong with. Each one costs the step's credits again. */
  retakes?: number
  concurrency?: number
  onEvent?: (event: ReelEvent) => void
}

/**
 * Makes every clip of the plan, checks each one against the photographs it was to start and end on,
 * and joins them. A clip that fails the check is made again while retakes are left; the take with the
 * fewest problems is kept, and its problems are reported rather than hidden.
 */
export async function renderReel(deps: ReelDeps, plan: ReelPlan, options: ReelOptions = {}): Promise<ReelReport> {
  const before = deps.store.balance()
  const results = await mapLimit(plan.steps, options.concurrency ?? 4, async (step) => {
    const result = await renderStep(deps, plan.videoModel, step, options)
    options.onEvent?.({ type: 'step_finished', result })
    return result
  })

  let finalAssetId: Id | null = null
  if (results.every((result) => result.assetId)) {
    const paths = results.map((result) => deps.assets.pathOf(deps.store.getAsset(result.assetId as Id)))
    const media = await deps.assembler.concat(paths, frameSize(plan), { crossfadeS: CROSSFADE_S })
    finalAssetId = deps.assets.save(media, 'generated').id
    options.onEvent?.({ type: 'assembled', assetId: finalAssetId })
  }
  return { results, credits: before - deps.store.balance(), finalAssetId }
}

/** One clip: found if an earlier run made it, otherwise made, then measured, and made again while it fails and retakes are left. */
export async function renderStep(deps: ReelDeps, modelId: string, step: ReelStep, options: ReelOptions): Promise<ReelStepResult> {
  let best: ReelStepResult | null = null
  let made = 0
  for (let take = 0; take <= (options.retakes ?? 0); take++) {
    const key = stepKey(modelId, step, take)
    const earlier = deps.store.findCreationByKey(key)
    const creation: Creation =
      earlier?.status === 'succeeded'
        ? earlier
        : await deps.creations.generate({ modelId, params: step.params, idempotencyKey: key }, options)
    if (creation !== earlier) made++

    const result: ReelStepResult = {
      step,
      status: creation.status === 'succeeded' ? 'done' : 'failed',
      creationId: creation.id,
      assetId: creation.assetId,
      takes: made,
      problems: [],
      measure: null,
      error: creation.error,
    }
    if (creation.assetId && deps.measureClip) {
      const picture = (assetId: Id | null | undefined) => (assetId ? deps.assets.pathOf(deps.store.getAsset(assetId)) : undefined)
      const expect: ClipExpectation = { kind: step.kind, first: picture(step.params.firstFrameAssetId), last: picture(step.params.lastFrameAssetId) }
      result.measure = await deps.measureClip(deps.assets.pathOf(deps.store.getAsset(creation.assetId)), expect)
      result.problems = clipProblems(result.measure, expect)
    }
    if (!best || better(result, best)) best = result
    if (best.status === 'done' && best.problems.length === 0) break
  }
  return { ...(best as ReelStepResult), takes: made }
}

function better(a: ReelStepResult, b: ReelStepResult): boolean {
  if ((a.status === 'done') !== (b.status === 'done')) return a.status === 'done'
  return a.problems.length < b.problems.length
}

/** Same model, same pictures, same words, same settings: the same clip. The take number tells retakes apart. */
function stepKey(modelId: string, step: ReelStep, take: number): string {
  return `reel:${hashOf({ model: modelId, params: step.params })}${take > 0 ? `:take${take + 1}` : ''}`
}

// ---- fitting the request to the model -------------------------------------------

function modelsThatTravel(deps: ReelDeps): string[] {
  return deps.registry
    .listModels('video')
    .filter((model): model is VideoModel => model.kind === 'video' && model.lastFrame)
    .map((model) => model.id)
}

export function nearestDuration(model: VideoModel, wanted: number): number {
  return [...model.durations].sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted) || a - b)[0] as number
}

export async function nearestRatio(deps: ReelDeps, model: VideoModel, photo: Id): Promise<AspectRatio> {
  if (!deps.sizeOf) return model.aspectRatios[0] as AspectRatio
  const { width, height } = await deps.sizeOf(deps.assets.pathOf(deps.store.getAsset(photo)))
  const shape = Math.log(width / height)
  const distance = (ratio: AspectRatio) => {
    const [w, h] = ratio.split(':').map(Number) as [number, number]
    return Math.abs(Math.log(w / h) - shape)
  }
  return [...model.aspectRatios].sort((a, b) => distance(a) - distance(b))[0] as AspectRatio
}

/** The photograph cut to the frame, as an asset. The same photograph and frame give the same asset back. */
export async function fitted(deps: ReelDeps, photo: Id, frame: { aspectRatio: AspectRatio; resolution: Resolution }): Promise<Id> {
  const asset = deps.store.getAsset(photo)
  if (asset.kind !== 'image') throw new StudioError('invalid_params', `${photo} is a ${asset.kind}, and a reel is made from photographs`)
  if (!deps.fitPicture) return photo
  return deps.assets.save(await deps.fitPicture(deps.assets.pathOf(asset), frameSize(frame)), 'upload').id
}
