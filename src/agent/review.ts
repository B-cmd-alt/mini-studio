import { z } from 'zod'
import type { AssetStore, Media } from '../domain/assets.ts'
import type { Store } from '../domain/store.ts'
import type { Id, Shot } from '../domain/types.ts'
import { completeStructured } from '../llm/structured.ts'
import type { ChatModel, ContentPart } from '../llm/types.ts'
import { NO_TRACE } from '../obs/trace.ts'
import type { Tracer } from '../obs/trace.ts'
import { mapLimit } from '../util/async.ts'
import { loadFilm } from '../workflows/film.ts'
import type { Film } from '../workflows/film.ts'

// The reviewer is a sub-agent with its own context: it sees one shot's
// storyboard entry and the pictures made for it, nothing else. One runs per
// shot, in parallel, and the director only gets the verdicts back.

export const verdictSchema = z.object({
  matches: z.boolean().describe('True when the pictures show what the storyboard entry says, with the right characters'),
  issues: z.array(z.string()).describe('Problems that are visible in the pictures. Empty when it matches.'),
  fix: z.string().describe('How to reword the shot description so the next attempt avoids the problems. Empty when it matches.'),
})

export interface ShotReview extends z.infer<typeof verdictSchema> {
  shot: number
  lookedAt: 'picture' | 'picture and clip'
}

export interface ReviewDeps {
  store: Store
  assets: AssetStore
  chat: ChatModel
  sampleFrames: ((clipPath: string, durationS: number) => Promise<Media[]>) | null
  tracer?: Tracer
}

const SYSTEM =
  'You are the continuity reviewer for a short film made of AI-generated clips. You are shown one shot: its ' +
  'storyboard entry, the key picture generated for it, a few frames from the generated clip when there is one, and ' +
  'the reference picture of each character in the shot. Decide whether what was generated shows what the entry says. ' +
  'Check that every listed character is present exactly once and looks like its reference, that nobody appears who ' +
  'is not listed, that the action shown is the action described, that the place fits, and that there is no text, ' +
  'watermark or malformed anatomy. Differences in pose or framing are fine. Report only problems you can see.'

/** Reviews the rendered shots of a film. Shots without a key picture are left out. */
export async function reviewShots(deps: ReviewDeps, projectId: Id, only?: readonly number[]): Promise<ShotReview[]> {
  const film = loadFilm(deps.store, projectId)
  const shots = film.shots.filter((shot) => shot.keyframeAssetId && (!only || only.includes(shot.idx)))
  const tracer = deps.tracer ?? NO_TRACE
  return mapLimit(shots, 4, (shot) =>
    tracer.span('agent', `reviewer: shot ${shot.idx}`, { shot: shot.idx, description: shot.description }, () =>
      reviewShot({ ...deps, chat: tracer.chat(deps.chat) }, film, shot),
    ),
  )
}

async function reviewShot(deps: ReviewDeps, film: Film, shot: Shot): Promise<ShotReview> {
  const location = film.locations.find((l) => l.id === shot.locationId)
  const cast = film.characters.filter((c) => shot.characterIds.includes(c.id))
  const frames =
    shot.clipAssetId && deps.sampleFrames
      ? await deps.sampleFrames(deps.assets.pathOf(deps.store.getAsset(shot.clipAssetId)), shot.durationS)
      : []

  const content: ContentPart[] = [
    {
      type: 'text',
      text: [
        `Storyboard entry for shot ${shot.idx}`,
        `What happens: ${shot.description}`,
        ...(shot.camera ? [`Camera: ${shot.camera}`] : []),
        `Place: ${location?.name ?? 'unknown'} (${location?.description ?? ''})`,
        `Characters in the shot: ${cast.map((c) => `${c.name} (${c.description})`).join('; ') || 'none'}`,
        `Style: ${film.project.style}`,
        '',
        'Key picture:',
      ].join('\n'),
    },
    { type: 'image', media: deps.assets.read(shot.keyframeAssetId as Id) },
    ...frames.flatMap((media, i): ContentPart[] => [
      { type: 'text', text: `Frame ${i + 1} of ${frames.length} from the clip:` },
      { type: 'image', media },
    ]),
    ...cast.flatMap((character): ContentPart[] =>
      character.refAssetId
        ? [
            { type: 'text', text: `Reference for ${character.name}:` },
            { type: 'image', media: deps.assets.read(character.refAssetId) },
          ]
        : [],
    ),
  ]

  const { value } = await completeStructured(deps.chat, 'verdict', verdictSchema, [
    { role: 'system', content: SYSTEM },
    { role: 'user', content },
  ])
  return { shot: shot.idx, ...value, lookedAt: frames.length > 0 ? 'picture and clip' : 'picture' }
}
