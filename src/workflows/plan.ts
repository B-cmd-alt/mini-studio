import { z } from 'zod'
import type { Store } from '../domain/store.ts'
import type { AspectRatio, Character, Id, Location, Project, ProjectMode, Resolution, Shot } from '../domain/types.ts'
import { completeStructured } from '../llm/structured.ts'
import type { ChatModel, Usage } from '../llm/types.ts'
import { StudioError } from '../util/errors.ts'
import { newId } from '../util/ids.ts'

// Planning: an idea becomes a script with a cast, then a storyboard. Both are
// one structured model call each. Nothing here costs credits.

export interface Brief {
  idea: string
  /** Free-text constraints from the user, e.g. "for children, no more than 3 scenes". */
  requirements?: string
  /** A visual style to hold to. When empty the scriptwriter picks one. */
  style?: string
  /** How many shots to aim for. */
  shots?: number
  mode?: ProjectMode
  aspectRatio?: AspectRatio
  resolution?: Resolution
  audio?: boolean
  imageModel: string
  videoModel: string
}

export const scriptDraftSchema = z.object({
  title: z.string().describe('A short title for the film'),
  style: z.string().describe('One sentence naming the visual style every picture will use, e.g. "soft watercolor storybook illustration"'),
  script: z.string().describe('The story as short beats, one per line, in the order they happen'),
  characters: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().describe('Appearance only: what it is, build, colors, clothing, one distinguishing detail'),
      }),
    )
    .min(1)
    .max(4),
  locations: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().describe('What the place looks like: setting, time of day, light, main colors'),
      }),
    )
    .min(1)
    .max(4),
})
export type ScriptDraft = z.infer<typeof scriptDraftSchema>

export interface StoryboardLimits {
  characters: readonly string[]
  locations: readonly string[]
  /** The clip lengths the video model can make. */
  durations: readonly number[]
  maxShots: number
}

/** The storyboard shape for one film. Names and durations are enums, so a reply that invents a character does not pass. */
export function storyboardSchema(limits: StoryboardLimits) {
  return z.object({
    shots: z
      .array(
        z.object({
          location: z.enum(limits.locations as [string, ...string[]]),
          characters: z.array(z.enum(limits.characters as [string, ...string[]])),
          description: z.string().describe('What is seen and what happens in this shot, one or two sentences, present tense'),
          camera: z.string().describe('Framing and movement, e.g. "wide shot, slow push-in"'),
          dialogue: z.string().describe('The line spoken in this shot, or an empty string'),
          durationS: z.literal(limits.durations as number[]).describe('Length of the clip in seconds'),
        }),
      )
      .min(1)
      .max(limits.maxShots),
  })
}
export type StoryboardDraft = z.infer<ReturnType<typeof storyboardSchema>>

/**
 * `maxShots` is the shot budget. The scriptwriter is told to write one line
 * per shot, so the storyboard artist has one beat to place in each shot and
 * is not left to pack several beats into one.
 */
export async function writeScript(
  chat: ChatModel,
  brief: Brief,
  maxShots: number = brief.shots ?? 8,
): Promise<{ draft: ScriptDraft; usage: Usage }> {
  const { value, usage } = await completeStructured(chat, 'script', scriptDraftSchema, [
    {
      role: 'system',
      content:
        'You are the scriptwriter for a short film made of AI-generated clips. Write a story that can be shown in a few ' +
        'short shots: few characters, few places, clear visible actions, a beginning, a turn and an ending. ' +
        'Write the script as plain story beats, one per line, without shot numbers or headings. Each line becomes ' +
        'one shot of a few seconds, so each line is one visible action in one place, and there are no more lines ' +
        'than the film has shots. Leave out anything that would need a shot of its own and does not get one. ' +
        'Describe each character and place by appearance only, precisely enough that an illustrator would draw the ' +
        'same one every time. Follow the requirements exactly.',
    },
    {
      role: 'user',
      content: [
        `Idea: ${brief.idea}`,
        brief.requirements ? `Requirements: ${brief.requirements}` : '',
        brief.style ? `Visual style (use this): ${brief.style}` : '',
        brief.shots ? `The film has ${brief.shots} shots: write ${brief.shots} lines.` : `The film has at most ${maxShots} shots: write at most ${maxShots} lines.`,
      ]
        .filter(Boolean)
        .join('\n'),
    },
  ])
  return { draft: value, usage }
}

// Used when the shot-plan skill is not installed. The skill is the full version of this.
const FALLBACK_SHOT_RULES =
  'Each shot is one continuous clip of a few seconds in one place: it shows one action, not a sequence. Write one or ' +
  'two short sentences naming who is in the frame and the one thing that happens. Do not describe what characters ' +
  'or places look like; that is added from their own descriptions. List in `characters` everyone visible in the shot.'

export async function writeStoryboard(
  chat: ChatModel,
  input: { brief: Brief; script: ScriptDraft; limits: StoryboardLimits; rules?: string },
): Promise<{ draft: StoryboardDraft; usage: Usage }> {
  const { brief, script, limits } = input
  const { value, usage } = await completeStructured(chat, 'storyboard', storyboardSchema(limits), [
    {
      role: 'system',
      content:
        'You are the storyboard artist. Turn the script into a shot list, keeping the story order and using only ' +
        'the listed characters and locations. Follow these rules for every shot.\n\n' +
        (input.rules || FALLBACK_SHOT_RULES),
    },
    {
      role: 'user',
      content: [
        `Title: ${script.title}`,
        `Script:\n${script.script}`,
        `Characters: ${script.characters.map((c) => `${c.name} (${c.description})`).join('; ')}`,
        `Locations: ${script.locations.map((l) => `${l.name} (${l.description})`).join('; ')}`,
        brief.requirements ? `Requirements: ${brief.requirements}` : '',
        brief.shots ? `Aim for ${brief.shots} shots.` : `Use at most ${limits.maxShots} shots.`,
        `Each shot lasts ${limits.durations.join(', ')} seconds.`,
      ]
        .filter(Boolean)
        .join('\n\n'),
    },
  ])
  return { draft: value, usage }
}

/**
 * A second look at a storyboard by a sub-agent that did not write it. It
 * rewrites any shot that holds more than one action so that it shows only the
 * action the story needs, and leaves the others exactly as they are. The
 * number and order of shots do not change, so limits from the brief still hold.
 */
export async function tightenStoryboard(
  chat: ChatModel,
  input: { draft: StoryboardDraft; limits: StoryboardLimits; rules?: string },
): Promise<{ draft: StoryboardDraft; usage: Usage }> {
  const count = input.draft.shots.length
  const schema = storyboardSchema(input.limits).refine((value) => value.shots.length === count, {
    message: `Return exactly ${count} shots, in the same order`,
  })
  const { value, usage } = await completeStructured(chat, 'storyboard_edit', schema, [
    {
      role: 'system',
      content:
        'You are a storyboard editor. You are given a shot list. Check every shot against the rules below. A shot ' +
        'that shows more than one action ("does this, then that", "while", two characters each doing something ' +
        'different) must be rewritten to show only the one action the story needs most at that point, in one short ' +
        'sentence, with a length that fits that action. Copy every other shot unchanged. Keep the number and the ' +
        'order of the shots, and each shot\'s location.\n\n' +
        (input.rules || FALLBACK_SHOT_RULES),
    },
    { role: 'user', content: JSON.stringify(input.draft.shots, null, 2) },
  ])
  return { draft: value, usage }
}

// ---- saving a plan ------------------------------------------------------------

export function createProject(store: Store, brief: Brief, script: ScriptDraft): Project {
  const at = new Date().toISOString()
  const project: Project = {
    id: newId('prj'),
    title: script.title,
    brief: [brief.idea, brief.requirements].filter(Boolean).join('\n'),
    mode: brief.mode ?? 'guide',
    style: brief.style || script.style,
    aspectRatio: brief.aspectRatio ?? '16:9',
    resolution: brief.resolution ?? '720p',
    audio: brief.audio ?? false,
    imageModel: brief.imageModel,
    videoModel: brief.videoModel,
    budgetCredits: 0,
    finalAssetId: null,
    finalHash: null,
    createdAt: at,
    updatedAt: at,
  }
  store.tx(() => {
    store.insertProject(project)
    store.addScript(project.id, script.script)
    for (const character of script.characters) {
      store.insertCharacter({ id: newId('chr'), projectId: project.id, ...character, refAssetId: null, refHash: null })
    }
    for (const location of script.locations) {
      store.insertLocation({ id: newId('loc'), projectId: project.id, ...location, refAssetId: null, refHash: null })
    }
  })
  return project
}

export interface ShotInput {
  location: string
  characters: readonly string[]
  description: string
  camera?: string
  dialogue?: string
  durationS: number
}

/** Turns a shot written with names into a row with ids. Fails on a name the project does not have. */
export function shotFromInput(
  input: ShotInput,
  context: { projectId: Id; idx: number; characters: readonly Character[]; locations: readonly Location[] },
): Shot {
  const location = context.locations.find((l) => sameName(l.name, input.location))
  if (!location) {
    throw new StudioError(
      'invalid_params',
      `No location named "${input.location}". The project has: ${context.locations.map((l) => l.name).join(', ')}`,
    )
  }
  const characterIds = input.characters.map((name) => {
    const character = context.characters.find((c) => sameName(c.name, name))
    if (!character) {
      throw new StudioError(
        'invalid_params',
        `No character named "${name}". The project has: ${context.characters.map((c) => c.name).join(', ')}`,
      )
    }
    return character.id
  })
  return {
    id: newId('sht'),
    projectId: context.projectId,
    idx: context.idx,
    locationId: location.id,
    characterIds,
    description: input.description,
    camera: input.camera ?? '',
    dialogue: input.dialogue ?? '',
    durationS: input.durationS,
    keyframeAssetId: null,
    keyframeHash: null,
    clipAssetId: null,
    clipHash: null,
  }
}

export function saveStoryboard(store: Store, projectId: Id, shots: readonly ShotInput[]): Shot[] {
  const characters = store.listCharacters(projectId)
  const locations = store.listLocations(projectId)
  return store.tx(() => {
    for (const old of store.listShots(projectId)) store.deleteShot(old.id)
    return shots.map((input, i) => {
      const shot = shotFromInput(input, { projectId, idx: i + 1, characters, locations })
      store.insertShot(shot)
      return shot
    })
  })
}

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}
