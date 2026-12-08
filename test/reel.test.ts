import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { frameSize } from '../src/domain/types.ts'
import { spans } from '../src/cli/format.ts'
import { ScriptedChat } from '../src/llm/scripted.ts'
import { videoCatalogDrift } from '../src/vendors/drift.ts'
import { OpenRouterProvider } from '../src/vendors/openrouter.ts'
import type { MockOptions } from '../src/vendors/mock.ts'
import type { VideoModel } from '../src/vendors/types.ts'
import { colorClip, FfmpegAssembler, ffmpegAvailable, fitPicture, sizeOf } from '../src/workflows/ffmpeg.ts'
import { clipProblems, measureClip } from '../src/workflows/measure.ts'
import type { ClipMeasure } from '../src/workflows/measure.ts'
import { CROSSFADE_S, describeReel, planReel, renderReel } from '../src/workflows/reel.ts'
import type { ReelDeps } from '../src/workflows/reel.ts'
import { BytesAssembler, testBackend, videoParams } from './helpers.ts'

const PNG = { mime: 'image/png' }

function reelBackend(deps: Partial<ReelDeps> = {}, mock: MockOptions = {}) {
  const backend = testBackend({ mock })
  const assembler = new BytesAssembler()
  const photos = ['one', 'two', 'three'].map((name) => backend.assets.save({ bytes: new TextEncoder().encode(name), ...PNG }, 'upload').id)
  return { ...backend, assembler, photos, deps: { ...backend, assembler, ...deps } satisfies ReelDeps }
}

const fine: ClipMeasure = { frames: 96, fps: 24, width: 720, height: 960, startOff: 0.5, endOff: 0.5, motion: 0.3, busiest: 1, jump: 0, jumpAtS: 0, drift: 1, frozenTail: 0 }

// ---- last frames --------------------------------------------------------------

test('a clip can be told which picture to end on, only with one to start from and a model that can', () => {
  const { creations, assets } = testBackend()
  const picture = assets.save({ bytes: new TextEncoder().encode('a'), ...PNG }, 'upload').id

  assert.equal(creations.quote('mock/video', videoParams({ firstFrameAssetId: picture, lastFrameAssetId: picture })).credits, 12)
  assert.throws(() => creations.quote('mock/video', videoParams({ lastFrameAssetId: picture })), /an image to end on needs an image to start from/)
})

test('the vendor is sent both pictures, each marked with its place in the clip', async () => {
  const bodies: { frame_images?: { frame_type: string }[] }[] = []
  const provider = new OpenRouterProvider({
    apiKey: 'test',
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ id: 'job_1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  const model = { kind: 'video', id: 'x/y', vendor: 'openrouter' } as VideoModel
  const picture = { bytes: new Uint8Array([1]), ...PNG }

  await provider.submit({ model, params: videoParams(), references: [], firstFrame: picture, lastFrame: picture })
  await provider.submit({ model, params: videoParams(), references: [], firstFrame: null, lastFrame: null })

  assert.deepEqual(bodies[0]?.frame_images?.map((frame) => frame.frame_type), ['first_frame', 'last_frame'])
  assert.equal(bodies[1]?.frame_images, undefined)
})

test('a frame takes its short side from the resolution and its long side from the ratio', () => {
  assert.deepEqual(frameSize({ aspectRatio: '16:9', resolution: '720p' }), { width: 1280, height: 720 })
  assert.deepEqual(frameSize({ aspectRatio: '3:4', resolution: '1080p' }), { width: 1080, height: 1440 })
  assert.deepEqual(frameSize({ aspectRatio: '1:1', resolution: '480p' }), { width: 480, height: 480 })
  assert.equal(spans([2, 3, 4, 5, 8, 10, 11]), '2-5/8/10/11')
})

test('a catalog that no longer matches the vendor is told where', async () => {
  const ours = { kind: 'video', id: 'a/one', firstFrame: true, lastFrame: false, aspectRatios: ['16:9', '3:4'], durations: [4, 6], usdPerSecond: { '720p': { silent: 0.1 } } }
  const live = [
    { id: 'a/one', supported_frame_images: ['first_frame', 'last_frame'], supported_aspect_ratios: ['16:9'], supported_durations: [4, 6, 8], supported_resolutions: ['720p'] },
    { id: 'b/new' },
  ]
  const fetch = async () => new Response(JSON.stringify({ data: live }), { status: 200 })

  const drift = await videoCatalogDrift([ours as unknown as VideoModel, { ...ours, id: 'c/gone' } as unknown as VideoModel], { apiKey: 'test', fetch })

  assert.deepEqual(drift.differences, [
    'a/one: the vendor offers a last frame and the catalog does not use it',
    'a/one: the vendor does not offer aspect ratio 3:4',
    'c/gone: the vendor no longer lists it',
  ])
  assert.deepEqual(drift.unlisted, ['b/new'])
})

// ---- a reel -------------------------------------------------------------------

test('a reel rests on each photograph and travels to the next, and every travel ends on the next photograph', async () => {
  const { deps, photos } = reelBackend()

  const plan = await planReel(deps, { photos, videoModel: 'mock/video', holdS: 5, travelS: 6, holds: ['Mist drifts.'] })

  assert.deepEqual(plan.steps.map((step) => step.label), [
    'hold on photograph 1',
    'travel from photograph 1 to 2',
    'hold on photograph 2',
    'travel from photograph 2 to 3',
    'hold on photograph 3',
  ])
  // The mock makes 4, 6 or 8 seconds: a 5 second hold becomes 4, the nearest it can make.
  assert.deepEqual(plan.steps.map((step) => step.params.durationS), [4, 6, 4, 6, 4])
  const [hold, travel] = plan.steps
  assert.match(hold?.params.prompt ?? '', /^Static locked-off shot.* Mist drifts\. Everything else stays/)
  assert.equal(hold?.params.lastFrameAssetId, null)
  assert.deepEqual([travel?.params.firstFrameAssetId, travel?.params.lastFrameAssetId], [photos[0], photos[1]])
  assert.match(travel?.params.prompt ?? '', /No dissolve/)
  assert.equal(plan.credits, 3 * 12 + 2 * 18)
  assert.equal(plan.seconds, 24 - 4 * CROSSFADE_S)
})

test('a model that cannot end on a picture is refused for a reel, with the ones that can', async () => {
  const { deps, photos, registry } = reelBackend()
  const firstOnly = { ...(registry.model('mock/video') as VideoModel), id: 'mock/first-only', lastFrame: false }
  registry.register(registry.providerFor(firstOnly), [firstOnly])

  await assert.rejects(planReel(deps, { photos, videoModel: 'mock/first-only' }), /cannot end a clip on a picture.*mock\/video/)
})

test('making the same reel again pays for nothing and gives the same film', async () => {
  const { deps, photos, credits, assembler } = reelBackend()
  const plan = await planReel(deps, { photos: photos.slice(0, 2), videoModel: 'mock/video' })

  const first = await renderReel(deps, plan)
  assert.equal(first.credits, plan.credits)
  assert.ok(first.finalAssetId)
  const balance = credits.balance()

  const second = await renderReel(deps, plan)
  assert.equal(credits.balance(), balance)
  assert.equal(second.credits, 0)
  assert.equal(second.finalAssetId, first.finalAssetId)
  assert.deepEqual(second.results.map((result) => result.takes), [0, 0, 0])
  assert.equal(assembler.calls, 2)
})

test('a clip that fails its check is made again while retakes are left, and the better take is kept', async () => {
  let made = 0
  let firstTake = ''
  const { deps, photos, store } = reelBackend(
    {
      // The first take misses the picture it was to end on; any later one lands on it.
      measureClip: async (clipPath) => ((firstTake ||= clipPath) === clipPath ? { ...fine, endOff: 9 } : fine),
    },
    { renderVideo: async () => ({ bytes: new TextEncoder().encode(`take ${++made}`), mime: 'video/mp4' }) },
  )
  const plan = await planReel(deps, { photos: photos.slice(0, 2), videoModel: 'mock/video', holdS: 0 })
  assert.deepEqual(plan.steps.map((step) => step.kind), ['travel'])

  const kept = await renderReel(deps, plan)
  assert.deepEqual(kept.results[0]?.problems, ['it does not end on the picture it was to end on (9% off)'], 'with no retakes the problem is reported')
  assert.equal(kept.credits, 18)

  const retaken = await renderReel(deps, plan, { retakes: 1 })
  assert.deepEqual(retaken.results[0]?.problems, [])
  assert.equal(retaken.results[0]?.takes, 1, 'only the retake was made; the first take was found')
  assert.equal(retaken.credits, 18)
  assert.equal(store.listCreations({ kind: 'video', limit: 10 }).length, 2)
})

test('the planner writes what moves in each photograph and how to get to the next, and a wrong count is refused', async () => {
  const pictures = [1, 2].map((n) => ({ bytes: new Uint8Array([n]), ...PNG }))
  const good = new ScriptedChat([JSON.stringify({ holds: ['a', 'b'], travels: ['a to b'] })])
  assert.deepEqual(await describeReel(good, pictures), { holds: ['a', 'b'], travels: ['a to b'] })

  const short = new ScriptedChat([JSON.stringify({ holds: ['a'], travels: [] }), JSON.stringify({ holds: ['a'], travels: [] })])
  await assert.rejects(describeReel(short, pictures), /described 1 holds and 0 travels for 2 photographs/)
})

// ---- with real files ------------------------------------------------------------

test('what is wrong with a clip is said in words', () => {
  assert.deepEqual(clipProblems(fine, { kind: 'hold' }), [])
  assert.deepEqual(clipProblems({ ...fine, motion: 0.02, busiest: 0.4 }, { kind: 'hold' }), [], 'a small figure acting in a still photograph is movement')
  assert.deepEqual(clipProblems({ ...fine, motion: 0, busiest: 0, drift: 12, jump: 30, jumpAtS: 2 }, { kind: 'hold' }), [
    'nothing moves in it',
    'there is a cut or a pop at 2s (30 times the change around it)',
    'the camera was to hold still and the frame moved (12% drift)',
  ])
  assert.deepEqual(clipProblems({ ...fine, drift: 12 }, { kind: 'travel' }), [], 'a travel is meant to change the whole frame')
})

test('clips are faded into each other, measured, and pictures are cut to the frame', { skip: !ffmpegAvailable() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-reel-'))
  const frame = { width: 96, height: 128 }
  const paths = await Promise.all(
    ['ff0000', '0000ff'].map(async (color) => {
      const path = join(dir, `${color}.mp4`)
      writeFileSync(path, (await colorClip(color, 2, frame)).bytes)
      return path
    }),
  )

  const joined = join(dir, 'joined.mp4')
  writeFileSync(joined, (await new FfmpegAssembler().concat(paths, frame, { crossfadeS: 0.5 })).bytes)
  const measure = await measureClip(joined, { first: paths[0], last: paths[1] })
  // Two 48-frame clips, each without its last frame, sharing a 12-frame fade.
  assert.equal(measure.frames, 47 + 47 - 12)
  assert.ok((measure.startOff as number) < 1 && (measure.endOff as number) < 1, 'it starts on the first clip and ends on the second')
  assert.equal(measure.jump, 0, 'a fade is not a cut')

  const cut = join(dir, 'cut.mp4')
  writeFileSync(cut, (await new FfmpegAssembler().concat(paths, frame)).bytes)
  assert.ok((await measureClip(cut)).jump > 8, 'a hard cut between two colors is found')
  assert.deepEqual(clipProblems(await measureClip(paths[0] as string)), ['nothing moves in it'])

  const wide = join(dir, 'wide.png')
  writeFileSync(wide, (await fitPicture(paths[0] as string, { width: 200, height: 100 })).bytes)
  assert.deepEqual(await sizeOf(wide), { width: 200, height: 100 })
})
