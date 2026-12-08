import type { AssetStore } from '../domain/assets.ts'
import type { Store } from '../domain/store.ts'
import type { AspectRatio, Character, Id, Location, Project, Resolution, Shot } from '../domain/types.ts'
import { validateParams } from '../jobs/creations.ts'
import { StudioError } from '../util/errors.ts'
import type { Registry } from '../vendors/registry.ts'
import { loadFilm, uploadHash } from './film.ts'
import { shotFromInput } from './plan.ts'
import type { ShotInput } from './plan.ts'

// Changes to a plan after it exists. Each one only edits rows; nothing is
// rendered here. The next quote shows what the change made stale.

export interface EditDeps {
  store: Store
  registry: Registry
}

function shotAt(store: Store, projectId: Id, idx: number): Shot {
  const shots = store.listShots(projectId)
  const shot = shots.find((s) => s.idx === idx)
  if (!shot) throw new StudioError('not_found', `There is no shot ${idx}. The film has shots 1 to ${shots.length}.`)
  return shot
}

function assertDuration(deps: EditDeps, project: Project, durationS: number): void {
  const model = deps.registry.model(project.videoModel)
  if (model.kind === 'video' && !model.durations.includes(durationS)) {
    throw new StudioError(
      'invalid_params',
      `${model.id} cannot make a ${durationS}s clip (use ${model.durations.join(', ')})`,
    )
  }
}

export function editShot(deps: EditDeps, projectId: Id, idx: number, patch: Partial<ShotInput>): Shot {
  const { store } = deps
  const current = shotAt(store, projectId, idx)
  const film = loadFilm(store, projectId)
  if (patch.durationS !== undefined) assertDuration(deps, film.project, patch.durationS)

  // Names are resolved the same way as for a new shot, so a wrong name gets the same message.
  const resolved = shotFromInput(
    {
      location: patch.location ?? (film.locations.find((l) => l.id === current.locationId)?.name ?? ''),
      characters:
        patch.characters ??
        current.characterIds.map((id) => film.characters.find((c) => c.id === id)?.name ?? ''),
      description: patch.description ?? current.description,
      camera: patch.camera ?? current.camera,
      dialogue: patch.dialogue ?? current.dialogue,
      durationS: patch.durationS ?? current.durationS,
    },
    { projectId, idx, characters: film.characters, locations: film.locations },
  )
  store.updateShot(current.id, {
    locationId: resolved.locationId,
    characterIds: resolved.characterIds,
    description: resolved.description,
    camera: resolved.camera,
    dialogue: resolved.dialogue,
    durationS: resolved.durationS,
  })
  return shotAt(store, projectId, idx)
}

/** Adds a shot at position `at` (1-based). Without `at` it goes on the end. */
export function addShot(deps: EditDeps, projectId: Id, input: ShotInput, at?: number): Shot {
  const { store } = deps
  const film = loadFilm(store, projectId)
  assertDuration(deps, film.project, input.durationS)
  const idx = Math.min(Math.max(at ?? film.shots.length + 1, 1), film.shots.length + 1)
  const shot = shotFromInput(input, { projectId, idx, characters: film.characters, locations: film.locations })
  store.tx(() => {
    store.shiftShotsFrom(projectId, idx)
    store.insertShot(shot)
  })
  return shot
}

export function removeShot(deps: EditDeps, projectId: Id, idx: number): void {
  deps.store.deleteShot(shotAt(deps.store, projectId, idx).id)
}

function byName<T extends Character | Location>(items: readonly T[], name: string, what: string): T {
  const found = items.find((item) => item.name.trim().toLowerCase() === name.trim().toLowerCase())
  if (!found) {
    throw new StudioError('not_found', `No ${what} named "${name}". The project has: ${items.map((i) => i.name).join(', ')}`)
  }
  return found
}

export function editCharacter(deps: EditDeps, projectId: Id, name: string, patch: { name?: string; description?: string }): void {
  const character = byName(deps.store.listCharacters(projectId), name, 'character')
  deps.store.updateCharacter(character.id, patch)
}

export function editLocation(deps: EditDeps, projectId: Id, name: string, patch: { name?: string; description?: string }): void {
  const location = byName(deps.store.listLocations(projectId), name, 'location')
  deps.store.updateLocation(location.id, patch)
}

/** Uses an uploaded picture as the reference for a character or location instead of generating one. */
export function setReference(
  deps: EditDeps & { assets: AssetStore },
  projectId: Id,
  kind: 'character' | 'location',
  name: string,
  assetId: Id,
): void {
  const asset = deps.store.getAsset(assetId)
  if (asset.kind !== 'image') throw new StudioError('invalid_params', 'A reference has to be an image')
  const patch = { refAssetId: asset.id, refHash: uploadHash(asset.sha256) }
  if (kind === 'character') {
    deps.store.updateCharacter(byName(deps.store.listCharacters(projectId), name, 'character').id, patch)
  } else {
    deps.store.updateLocation(byName(deps.store.listLocations(projectId), name, 'location').id, patch)
  }
}

export interface ProjectSettings {
  title?: string
  style?: string
  aspectRatio?: AspectRatio
  resolution?: Resolution
  audio?: boolean
  imageModel?: string
  videoModel?: string
}

export function editProject(deps: EditDeps, projectId: Id, settings: ProjectSettings): Project {
  const next = { ...deps.store.getProject(projectId), ...settings }
  const problems = settingsProblems(deps, next, deps.store.listShots(projectId))
  if (problems.length > 0) throw new StudioError('invalid_params', problems.join('; '), problems)
  return deps.store.updateProject(projectId, settings)
}

/**
 * Everything about a plan that would make rendering fail, found without
 * spending anything. Empty means the plan can be rendered as it stands.
 */
export function filmProblems(deps: EditDeps, projectId: Id): string[] {
  const film = loadFilm(deps.store, projectId)
  const problems = settingsProblems(deps, film.project, film.shots)
  if (film.shots.length === 0) problems.push('the film has no shots')
  for (const shot of film.shots) {
    if (!shot.description.trim()) problems.push(`shot ${shot.idx} has no description`)
  }
  return problems
}

function settingsProblems(deps: EditDeps, project: Project, shots: readonly Shot[]): string[] {
  const problems: string[] = []
  const imageModel = deps.registry.model(project.imageModel)
  const videoModel = deps.registry.model(project.videoModel)
  problems.push(
    ...validateParams(imageModel, {
      kind: 'image',
      prompt: '-',
      aspectRatio: project.aspectRatio,
      referenceAssetIds: [],
    }).map((problem) => `${imageModel.id}: ${problem}`),
  )
  const durations = shots.length > 0 ? [...new Set(shots.map((shot) => shot.durationS))] : [undefined]
  for (const durationS of durations) {
    problems.push(
      ...validateParams(videoModel, {
        kind: 'video',
        prompt: '-',
        aspectRatio: project.aspectRatio,
        resolution: project.resolution,
        durationS: durationS ?? (videoModel.kind === 'video' ? (videoModel.durations[0] ?? 4) : 4),
        audio: project.audio,
        firstFrameAssetId: null,
        referenceAssetIds: [],
      }).map((problem) => `${videoModel.id}: ${problem}`),
    )
  }
  return [...new Set(problems)]
}
