import type { Creation, Id } from './domain/types.ts'
import type { Studio } from './studio.ts'
import { filmProblems } from './workflows/edits.ts'
import { loadFilm, quoteFilm, shotStates } from './workflows/film.ts'

// What the outside sees of a creation and of a film. The CLI's --json output,
// the MCP tools and the web app all return these shapes, so the three agree.

export function creationView(studio: Studio, creation: Creation) {
  const asset = creation.assetId ? studio.store.getAsset(creation.assetId) : null
  return {
    id: creation.id,
    status: creation.status,
    kind: creation.params.kind,
    model: creation.modelId,
    prompt: creation.params.prompt,
    /** Credits held while it runs, credits charged once it is final. */
    credits: studio.creations.charged(creation.id),
    attempts: creation.attempts,
    error: creation.error,
    assetId: creation.assetId,
    file: asset ? studio.assets.pathOf(asset) : null,
    createdAt: creation.createdAt,
  }
}

export type CreationView = ReturnType<typeof creationView>

export function filmView(studio: Studio, projectId: Id) {
  const film = loadFilm(studio.store, projectId)
  const states = shotStates(film)
  const quote = quoteFilm(studio, projectId)
  const file = (assetId: Id | null): string | null => (assetId ? studio.assets.pathOf(studio.store.getAsset(assetId)) : null)
  return {
    id: film.project.id,
    title: film.project.title,
    style: film.project.style,
    settings: {
      aspectRatio: film.project.aspectRatio,
      resolution: film.project.resolution,
      audio: film.project.audio,
      imageModel: film.project.imageModel,
      videoModel: film.project.videoModel,
    },
    script: film.script?.text ?? '',
    characters: film.characters.map((c) => ({
      name: c.name,
      description: c.description,
      referenceAssetId: c.refAssetId,
      reference: file(c.refAssetId),
    })),
    locations: film.locations.map((l) => ({
      name: l.name,
      description: l.description,
      referenceAssetId: l.refAssetId,
      reference: file(l.refAssetId),
    })),
    shots: film.shots.map((shot, i) => ({
      shot: shot.idx,
      location: film.locations.find((l) => l.id === shot.locationId)?.name ?? '',
      characters: shot.characterIds.map((id) => film.characters.find((c) => c.id === id)?.name ?? ''),
      description: shot.description,
      camera: shot.camera,
      dialogue: shot.dialogue,
      durationS: shot.durationS,
      /** missing, stale or ready */
      keyframe: states[i]?.keyframe ?? 'missing',
      clip: states[i]?.clip ?? 'missing',
      keyframeAssetId: shot.keyframeAssetId,
      clipAssetId: shot.clipAssetId,
      keyframeFile: file(shot.keyframeAssetId),
      clipFile: file(shot.clipAssetId),
    })),
    totalSeconds: quote.totalSeconds,
    /** What is not rendered or out of date, and what bringing it up to date costs. */
    stale: quote.steps.map((step) => step.label),
    creditsToUpdate: quote.credits,
    budgetCredits: film.project.budgetCredits,
    spentCredits: quote.spent,
    finalAssetId: film.project.finalAssetId,
    final: file(film.project.finalAssetId),
    finalUpToDate: film.project.finalAssetId !== null && quote.steps.length === 0,
    problems: filmProblems(studio, projectId),
  }
}

export type FilmView = ReturnType<typeof filmView>
