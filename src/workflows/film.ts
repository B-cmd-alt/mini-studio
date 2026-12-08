import type { AssetStore, Media } from '../domain/assets.ts'
import type { Store } from '../domain/store.ts'
import { frameSize } from '../domain/types.ts'
import type { Character, Id, Location, Project, Script, Shot } from '../domain/types.ts'
import type { CreateInput, Creations, WaitOptions } from '../jobs/creations.ts'
import { quoteCredits } from '../jobs/credits.ts'
import { mapLimit } from '../util/async.ts'
import { errorMessage, StudioError } from '../util/errors.ts'
import { hashOf } from '../util/ids.ts'
import type { Registry } from '../vendors/registry.ts'

// Rendering a film is a small build system. Every picture and clip remembers a
// hash of the inputs it was made from. A step is "stale" when the hash of its
// inputs today differs from the one stored, and only stale steps are rendered.
// So editing shot 4 re-renders shot 4, and changing a character's description
// re-renders every shot that character is in, without anyone listing them.

export interface Film {
  project: Project
  script: Script | null
  characters: Character[]
  locations: Location[]
  shots: Shot[]
}

export function loadFilm(store: Store, projectId: Id): Film {
  return {
    project: store.getProject(projectId),
    script: store.latestScript(projectId),
    characters: store.listCharacters(projectId),
    locations: store.listLocations(projectId),
    shots: store.listShots(projectId),
  }
}

// ---- prompts ------------------------------------------------------------------

export function characterPrompt(project: Project, character: Character): string {
  return `${project.style}. Character reference of ${character.name}: ${character.description}. Full body, neutral pose, plain light background, no text.`
}

export function locationPrompt(project: Project, location: Location): string {
  return `${project.style}. Establishing view of ${location.name}: ${location.description}. No people or animals, no text.`
}

export function keyframePrompt(film: Film, shot: Shot): string {
  const location = locationOf(film, shot)
  const cast = castOf(film, shot)
  return [
    `${film.project.style}.`,
    shot.description,
    shot.camera ? `Camera: ${shot.camera}.` : '',
    `Setting: ${location.name}, ${location.description}.`,
    cast.length > 0 ? `Characters: ${cast.map((c) => `${c.name} (${c.description})`).join('; ')}.` : '',
    'Match the reference images exactly. No text.',
  ]
    .filter(Boolean)
    .join(' ')
}

export function clipPrompt(shot: Shot): string {
  return [shot.description, shot.camera ? `Camera: ${shot.camera}.` : '', shot.dialogue ? `Spoken: "${shot.dialogue}"` : '']
    .filter(Boolean)
    .join(' ')
}

// ---- hashes -------------------------------------------------------------------

// A reference the user uploaded is never regenerated; its hash is fixed to the file.
export const uploadHash = (sha256: string): string => `upload:${sha256}`

function refHash(project: Project, subject: Character | Location, prompt: string): string {
  if (subject.refHash?.startsWith('upload:') && subject.refAssetId) return subject.refHash
  return hashOf({ prompt, model: project.imageModel, aspectRatio: project.aspectRatio })
}

const characterHash = (film: Film, c: Character): string => refHash(film.project, c, characterPrompt(film.project, c))
const locationHash = (film: Film, l: Location): string => refHash(film.project, l, locationPrompt(film.project, l))

export function keyframeHash(film: Film, shot: Shot): string {
  return hashOf({
    prompt: keyframePrompt(film, shot),
    model: film.project.imageModel,
    aspectRatio: film.project.aspectRatio,
    // The hashes of what it depends on, not their asset ids: this can be
    // computed before the references exist, which is what makes a quote possible.
    location: locationHash(film, locationOf(film, shot)),
    cast: castOf(film, shot).map((c) => characterHash(film, c)),
  })
}

export function clipHash(film: Film, shot: Shot): string {
  const { project } = film
  return hashOf({
    prompt: clipPrompt(shot),
    model: project.videoModel,
    aspectRatio: project.aspectRatio,
    resolution: project.resolution,
    durationS: shot.durationS,
    audio: project.audio,
    keyframe: keyframeHash(film, shot),
  })
}

function finalHash(film: Film): string {
  return hashOf(film.shots.map((shot) => clipHash(film, shot)))
}

// ---- what needs doing -----------------------------------------------------------

export type StepKind = 'character_ref' | 'location_ref' | 'keyframe' | 'clip'

export interface Step {
  kind: StepKind
  /** Id of the character, location or shot the step produces something for. */
  targetId: Id
  label: string
  hash: string
  modelId: string
  credits: number
}

/** The idempotency key of a step: what it is for plus the hash of its inputs. */
export const stepKey = (step: Step): string => `${step.targetId}:${step.kind}:${step.hash}`

const isCurrent = (assetId: Id | null, stored: string | null, expected: string): boolean =>
  assetId !== null && stored === expected

/** Every stale step, in the order they must run: references, then key pictures, then clips. */
export function pendingSteps(film: Film, registry: Registry): Step[] {
  const { project } = film
  const imageModel = registry.model(project.imageModel)
  const videoModel = registry.model(project.videoModel)
  const imageCredits = quoteCredits(imageModel, {
    kind: 'image',
    prompt: '-',
    aspectRatio: project.aspectRatio,
    referenceAssetIds: [],
  })
  const steps: Step[] = []

  for (const character of film.characters) {
    const hash = characterHash(film, character)
    if (isCurrent(character.refAssetId, character.refHash, hash)) continue
    steps.push({ kind: 'character_ref', targetId: character.id, label: `Reference: ${character.name}`, hash, modelId: imageModel.id, credits: imageCredits })
  }
  for (const location of film.locations) {
    const hash = locationHash(film, location)
    if (isCurrent(location.refAssetId, location.refHash, hash)) continue
    steps.push({ kind: 'location_ref', targetId: location.id, label: `Reference: ${location.name}`, hash, modelId: imageModel.id, credits: imageCredits })
  }
  for (const shot of film.shots) {
    const hash = keyframeHash(film, shot)
    if (isCurrent(shot.keyframeAssetId, shot.keyframeHash, hash)) continue
    steps.push({ kind: 'keyframe', targetId: shot.id, label: `Shot ${shot.idx} key picture`, hash, modelId: imageModel.id, credits: imageCredits })
  }
  for (const shot of film.shots) {
    const hash = clipHash(film, shot)
    if (isCurrent(shot.clipAssetId, shot.clipHash, hash)) continue
    const credits = quoteCredits(videoModel, {
      kind: 'video',
      prompt: '-',
      aspectRatio: project.aspectRatio,
      resolution: project.resolution,
      durationS: shot.durationS,
      audio: project.audio,
      firstFrameAssetId: null,
      referenceAssetIds: [],
    })
    steps.push({ kind: 'clip', targetId: shot.id, label: `Shot ${shot.idx} clip (${shot.durationS}s)`, hash, modelId: videoModel.id, credits })
  }
  return steps
}

export type PartState = 'missing' | 'stale' | 'ready'

export interface ShotState {
  idx: number
  keyframe: PartState
  clip: PartState
}

function partState(assetId: Id | null, stored: string | null, expected: string): PartState {
  if (assetId === null) return 'missing'
  return stored === expected ? 'ready' : 'stale'
}

/** Where each shot stands. Derived from the hashes every time, never stored. */
export function shotStates(film: Film): ShotState[] {
  return film.shots.map((shot) => ({
    idx: shot.idx,
    keyframe: partState(shot.keyframeAssetId, shot.keyframeHash, keyframeHash(film, shot)),
    clip: partState(shot.clipAssetId, shot.clipHash, clipHash(film, shot)),
  }))
}

// ---- quote and approval ---------------------------------------------------------

export interface FilmDeps {
  store: Store
  registry: Registry
  assets: AssetStore
  creations: Creations
  assembler: Assembler
}

export interface FilmQuote {
  projectId: Id
  steps: Step[]
  /** Credits needed to bring everything up to date. */
  credits: number
  /** Credits this project has used so far. */
  spent: number
  /** The most the user has approved spending on this project. */
  budget: number
  /** True when the budget already covers `credits`. */
  approved: boolean
  totalSeconds: number
}

export function quoteFilm(deps: Pick<FilmDeps, 'store' | 'registry'>, projectId: Id): FilmQuote {
  const film = loadFilm(deps.store, projectId)
  // A step whose creation already exists (a crash came between paying for it
  // and recording its output) is listed, but it costs nothing more.
  const steps = pendingSteps(film, deps.registry).map((step) => {
    const earlier = deps.store.findCreationByKey(stepKey(step))
    const paid = earlier !== null && earlier.status !== 'failed' && earlier.status !== 'canceled'
    return paid ? { ...step, credits: 0 } : step
  })
  const credits = steps.reduce((sum, step) => sum + step.credits, 0)
  const spent = deps.store.projectSpend(projectId)
  const budget = film.project.budgetCredits
  return {
    projectId,
    steps,
    credits,
    spent,
    budget,
    approved: credits <= budget - spent,
    totalSeconds: film.shots.reduce((sum, shot) => sum + shot.durationS, 0),
  }
}

/**
 * Records that the user agreed to the current quote. This is the only thing
 * that raises a project's budget, and it is called by the code that talks to
 * the user (CLI, web, chat harness), never by the model.
 */
export function approveFilm(deps: Pick<FilmDeps, 'store' | 'registry'>, projectId: Id): FilmQuote {
  const quote = quoteFilm(deps, projectId)
  if (!quote.approved) deps.store.updateProject(projectId, { budgetCredits: quote.spent + quote.credits })
  return quoteFilm(deps, projectId)
}

// ---- rendering ------------------------------------------------------------------

export interface JoinOptions {
  /**
   * Seconds each clip fades into the next, instead of a hard cut. For clips that are one take
   * (reel.ts): where one generated clip hands over to the next, the picture never matches to the
   * pixel, and a short fade hides it. The result has no sound.
   */
  crossfadeS?: number
  /**
   * With `crossfadeS`: for each join, true to cut hard instead. A story cuts inside a scene and
   * fades between scenes. One entry per join, so one fewer than the clips; absent means every join fades.
   */
  cuts?: readonly boolean[]
}

export interface Assembler {
  /** Joins clips, in order, into one video. */
  concat(clipPaths: string[], frame: { width: number; height: number }, options?: JoinOptions): Promise<Media>
}

export interface StepResult {
  step: Step
  status: 'done' | 'failed' | 'skipped'
  creationId: Id | null
  /** Credits actually charged for this step. */
  credits: number
  error: string | null
}

export interface RenderReport {
  projectId: Id
  results: StepResult[]
  /** Credits charged by this render. */
  credits: number
  finalAssetId: Id | null
  complete: boolean
}

export type RenderEvent =
  | { type: 'step_started'; step: Step }
  | { type: 'step_finished'; result: StepResult }
  | { type: 'assembled'; assetId: Id }

export interface RenderOptions {
  onEvent?: (event: RenderEvent) => void
  wait?: WaitOptions
  concurrency?: number
}

const STAGES: readonly (readonly StepKind[])[] = [['character_ref', 'location_ref'], ['keyframe'], ['clip']]

export async function renderFilm(deps: FilmDeps, projectId: Id, options: RenderOptions = {}): Promise<RenderReport> {
  const quote = quoteFilm(deps, projectId)
  if (!quote.approved) {
    throw new StudioError(
      'not_approved',
      `Rendering needs ${quote.credits} credits and ${Math.max(quote.budget - quote.spent, 0)} are approved. ` +
        'The user has to approve the quote first.',
    )
  }

  const results: StepResult[] = []
  for (const stage of STAGES) {
    // Reloaded for each stage: the stage before filled in the asset ids this one needs.
    const film = loadFilm(deps.store, projectId)
    const steps = pendingSteps(film, deps.registry).filter((step) => stage.includes(step.kind))
    const stageResults = await mapLimit(steps, options.concurrency ?? 4, async (step) => {
      const blocked = blockedBy(film, step)
      if (blocked) return { step, status: 'skipped', creationId: null, credits: 0, error: blocked } satisfies StepResult
      options.onEvent?.({ type: 'step_started', step })
      const result = await runStep(deps, film, step, options.wait)
      options.onEvent?.({ type: 'step_finished', result })
      return result
    })
    results.push(...stageResults)
  }

  const finalAssetId = await assemble(deps, projectId, options)
  return {
    projectId,
    results,
    credits: results.reduce((sum, result) => sum + result.credits, 0),
    finalAssetId,
    complete: finalAssetId !== null,
  }
}

/** Why a step cannot run yet, or null when its inputs are ready. */
function blockedBy(film: Film, step: Step): string | null {
  if (step.kind === 'keyframe') {
    const shot = shotById(film, step.targetId)
    const location = locationOf(film, shot)
    const missing = [
      ...(isCurrent(location.refAssetId, location.refHash, locationHash(film, location)) ? [] : [location.name]),
      ...castOf(film, shot)
        .filter((c) => !isCurrent(c.refAssetId, c.refHash, characterHash(film, c)))
        .map((c) => c.name),
    ]
    return missing.length > 0 ? `waiting on the reference for ${missing.join(', ')}` : null
  }
  if (step.kind === 'clip') {
    const shot = shotById(film, step.targetId)
    return isCurrent(shot.keyframeAssetId, shot.keyframeHash, keyframeHash(film, shot))
      ? null
      : 'waiting on its key picture'
  }
  return null
}

async function runStep(deps: FilmDeps, film: Film, step: Step, wait?: WaitOptions): Promise<StepResult> {
  try {
    const creation = await deps.creations.generate(
      {
        ...requestFor(deps, film, step),
        projectId: film.project.id,
        // Asking again after a crash finds the creation already made instead of paying for another.
        idempotencyKey: stepKey(step),
      },
      wait,
    )
    const credits = deps.creations.charged(creation.id)
    if (creation.status !== 'succeeded' || !creation.assetId) {
      return { step, status: 'failed', creationId: creation.id, credits, error: creation.error ?? creation.status }
    }
    saveOutput(deps.store, step, creation.assetId)
    return { step, status: 'done', creationId: creation.id, credits, error: null }
  } catch (err) {
    return { step, status: 'failed', creationId: null, credits: 0, error: errorMessage(err) }
  }
}

function requestFor(deps: FilmDeps, film: Film, step: Step): CreateInput {
  const { project } = film
  switch (step.kind) {
    case 'character_ref': {
      const character = film.characters.find((c) => c.id === step.targetId) as Character
      return imageRequest(project, characterPrompt(project, character), [])
    }
    case 'location_ref': {
      const location = film.locations.find((l) => l.id === step.targetId) as Location
      return imageRequest(project, locationPrompt(project, location), [])
    }
    case 'keyframe': {
      const shot = shotById(film, step.targetId)
      const references = [locationOf(film, shot).refAssetId, ...castOf(film, shot).map((c) => c.refAssetId)].filter(
        (id): id is Id => id !== null,
      )
      const limit = deps.registry.model(project.imageModel).maxReferences
      return imageRequest(project, keyframePrompt(film, shot), references.slice(0, limit))
    }
    case 'clip': {
      const shot = shotById(film, step.targetId)
      return {
        modelId: project.videoModel,
        params: {
          kind: 'video',
          prompt: clipPrompt(shot),
          aspectRatio: project.aspectRatio,
          resolution: project.resolution,
          durationS: shot.durationS,
          audio: project.audio,
          firstFrameAssetId: shot.keyframeAssetId,
          referenceAssetIds: [],
        },
      }
    }
  }
}

function imageRequest(project: Project, prompt: string, referenceAssetIds: Id[]): CreateInput {
  return {
    modelId: project.imageModel,
    params: { kind: 'image', prompt, aspectRatio: project.aspectRatio, referenceAssetIds },
  }
}

function saveOutput(store: Store, step: Step, assetId: Id): void {
  switch (step.kind) {
    case 'character_ref':
      return store.updateCharacter(step.targetId, { refAssetId: assetId, refHash: step.hash })
    case 'location_ref':
      return store.updateLocation(step.targetId, { refAssetId: assetId, refHash: step.hash })
    case 'keyframe':
      return store.updateShot(step.targetId, { keyframeAssetId: assetId, keyframeHash: step.hash })
    case 'clip':
      return store.updateShot(step.targetId, { clipAssetId: assetId, clipHash: step.hash })
  }
}

/** Joins the clips into the final cut when every clip is up to date. Returns null when some are not. */
async function assemble(deps: FilmDeps, projectId: Id, options: RenderOptions): Promise<Id | null> {
  const film = loadFilm(deps.store, projectId)
  const ready = film.shots.length > 0 && shotStates(film).every((state) => state.clip === 'ready')
  if (!ready) return null

  const hash = finalHash(film)
  if (film.project.finalAssetId && film.project.finalHash === hash) return film.project.finalAssetId

  const paths = film.shots.map((shot) => deps.assets.pathOf(deps.store.getAsset(shot.clipAssetId as Id)))
  const media = await deps.assembler.concat(paths, frameSize(film.project))
  const asset = deps.assets.save(media, 'generated')
  deps.store.updateProject(projectId, { finalAssetId: asset.id, finalHash: hash })
  options.onEvent?.({ type: 'assembled', assetId: asset.id })
  return asset.id
}

// ---- lookups ------------------------------------------------------------------

function shotById(film: Film, shotId: Id): Shot {
  const shot = film.shots.find((s) => s.id === shotId)
  if (!shot) throw new StudioError('not_found', `No shot with id ${shotId}`)
  return shot
}

function locationOf(film: Film, shot: Shot): Location {
  const location = film.locations.find((l) => l.id === shot.locationId)
  if (!location) throw new StudioError('not_found', `Shot ${shot.idx} points at a location that no longer exists`)
  return location
}

function castOf(film: Film, shot: Shot): Character[] {
  return shot.characterIds
    .map((id) => film.characters.find((c) => c.id === id))
    .filter((c): c is Character => c !== undefined)
}
