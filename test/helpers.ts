import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AssetStore } from '../src/domain/assets.ts'
import { Store } from '../src/domain/store.ts'
import type { ImageParams, VideoParams } from '../src/domain/types.ts'
import { Creations } from '../src/jobs/creations.ts'
import { Credits } from '../src/jobs/credits.ts'
import { MOCK_MODELS } from '../src/vendors/catalog.ts'
import { MockProvider } from '../src/vendors/mock.ts'
import type { MockOptions } from '../src/vendors/mock.ts'
import { Registry } from '../src/vendors/registry.ts'

/** A whole backend in memory: fresh database, temp asset folder, mock vendor, no waiting. */
export function testBackend(options: { credits?: number; mock?: MockOptions } = {}) {
  const store = new Store(':memory:')
  const assets = new AssetStore(mkdtempSync(join(tmpdir(), 'studio-test-')), store)
  const mock = new MockProvider(options.mock)
  const registry = new Registry().register(mock, MOCK_MODELS)
  const credits = new Credits(store)
  credits.grant(options.credits ?? 1000, 'test grant')
  const creations = new Creations({ store, registry, assets, credits, sleep: async () => {} })
  return { store, assets, mock, registry, credits, creations }
}

export function imageParams(overrides: Partial<ImageParams> = {}): ImageParams {
  return { kind: 'image', prompt: 'a tortoise on a forest path', aspectRatio: '16:9', referenceAssetIds: [], ...overrides }
}

export function videoParams(overrides: Partial<VideoParams> = {}): VideoParams {
  return {
    kind: 'video',
    prompt: 'the tortoise walks forward',
    aspectRatio: '16:9',
    resolution: '720p',
    durationS: 4,
    audio: false,
    firstFrameAssetId: null,
    referenceAssetIds: [],
    ...overrides,
  }
}

// ---- film fixtures --------------------------------------------------------------

import type { Media } from '../src/domain/assets.ts'
import { ScriptedChat } from '../src/llm/scripted.ts'
import type { ScriptedReply } from '../src/llm/scripted.ts'
import type { Assembler, FilmDeps } from '../src/workflows/film.ts'
import type { Brief, ScriptDraft, ShotInput } from '../src/workflows/plan.ts'

/** Joins the clip files byte for byte. Enough to tell whether the final cut was rebuilt. */
export class BytesAssembler implements Assembler {
  calls = 0
  async concat(clipPaths: string[]): Promise<Media> {
    this.calls++
    const { readFileSync } = await import('node:fs')
    return { bytes: Buffer.concat(clipPaths.map((path) => readFileSync(path))), mime: 'video/mp4' }
  }
}

export const BRIEF: Brief = {
  idea: 'The tortoise and the hare race through the forest',
  requirements: 'For children, three shots',
  imageModel: 'mock/image',
  videoModel: 'mock/video',
}

export const SCRIPT: ScriptDraft = {
  title: 'The Tortoise and the Hare',
  style: 'Soft watercolor storybook illustration',
  script: 'The hare mocks the tortoise.\nThe hare naps under a tree.\nThe tortoise crosses the finish line.',
  characters: [
    { name: 'Tortoise', description: 'a small green tortoise with a red scarf' },
    { name: 'Hare', description: 'a tall grey hare with long ears and a blue vest' },
  ],
  locations: [
    { name: 'Forest path', description: 'a sunny dirt path between tall trees' },
    { name: 'Finish line', description: 'a meadow with a ribbon stretched between two posts' },
  ],
}

export const SHOTS: ShotInput[] = [
  { location: 'Forest path', characters: ['Tortoise', 'Hare'], description: 'The hare laughs at the tortoise at the start of the race.', camera: 'wide shot', dialogue: '', durationS: 4 },
  { location: 'Forest path', characters: ['Hare'], description: 'The hare lies down under a tree and falls asleep.', camera: 'medium shot', dialogue: '', durationS: 6 },
  { location: 'Finish line', characters: ['Tortoise'], description: 'The tortoise walks through the ribbon.', camera: 'low angle', dialogue: '', durationS: 4 },
]

/** What the three planning sub-agents say: the scriptwriter, the storyboard artist, and the editor, who changes nothing here. */
export const PLAN_REPLIES: ScriptedReply[] = [JSON.stringify(SCRIPT), JSON.stringify({ shots: SHOTS }), JSON.stringify({ shots: SHOTS })]

/** A backend with a scripted planner that answers with SCRIPT, then SHOTS, then whatever `more` holds. */
export function filmBackend(options: { credits?: number; replies?: ScriptedReply[] } = {}) {
  const backend = testBackend({ credits: options.credits })
  const chat = new ScriptedChat(options.replies ?? PLAN_REPLIES)
  const assembler = new BytesAssembler()
  const deps: FilmDeps & { chat: ScriptedChat } = { ...backend, chat, assembler }
  return { ...backend, chat, assembler, deps }
}

// ---- a whole studio for agent tests ---------------------------------------------

import type { Studio } from '../src/studio.ts'

/** A Studio on the mock vendor whose chat model is scripted. `replies` are consumed in order by every model call: the director's and its sub-agents'. */
export function testStudio(options: { credits?: number; replies?: ScriptedReply[] } = {}) {
  const backend = filmBackend({ credits: options.credits, replies: options.replies ?? [] })
  const studio: Studio = {
    ...backend.deps,
    home: backend.assets.dir,
    vendor: 'mock',
    credits: backend.credits,
    defaults: { imageModel: 'mock/image', videoModel: 'mock/video' },
    sampleFrames: null,
  }
  return { ...backend, studio }
}

/** A scripted reply that calls one tool. */
export const call = (name: string, args: unknown = {}): ScriptedReply => ({ toolCalls: [{ name, arguments: args }] })
