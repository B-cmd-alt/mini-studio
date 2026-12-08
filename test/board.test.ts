import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Media } from '../src/domain/assets.ts'
import { OpenRouterProvider } from '../src/vendors/openrouter.ts'
import type { ImageModel, VideoModel } from '../src/vendors/types.ts'
import { planBoard, renderBoard } from '../src/workflows/board.ts'
import type { ShotInput } from '../src/workflows/board.ts'
import { composePicture } from '../src/workflows/compose.ts'
import { colorClip, FfmpegAssembler, ffmpeg, ffmpegAvailable, fitPicture } from '../src/workflows/ffmpeg.ts'
import type { Assembler, JoinOptions } from '../src/workflows/film.ts'
import { measureClip } from '../src/workflows/measure.ts'
import { CROSSFADE_S } from '../src/workflows/reel.ts'
import { imageParams, testBackend } from './helpers.ts'

const PNG = { mime: 'image/png' }

/** Joins nothing, and remembers how it was asked to. */
class NotingAssembler implements Assembler {
  asked: JoinOptions[] = []
  async concat(clipPaths: string[], _frame: unknown, options: JoinOptions = {}): Promise<Media> {
    this.asked.push(options)
    return { bytes: new TextEncoder().encode(clipPaths.join('+')), mime: 'video/mp4' }
  }
}

function boardBackend() {
  const backend = testBackend()
  const assembler = new NotingAssembler()
  const [a, b, c] = ['one', 'two', 'three'].map((name) => backend.assets.save({ bytes: new TextEncoder().encode(name), ...PNG }, 'upload').id) as [string, string, string]
  const shots: ShotInput[] = [
    { id: '01', first: a, prompt: 'The small one blinks.', seconds: 4 },
    { id: '02', first: a, last: b, prompt: 'It throws the ball.', seconds: 6 },
    { id: '03', first: b, last: c, prompt: 'The camera follows the ball down.', seconds: 6, camera: 'moving', join: 'fade' },
  ]
  return { ...backend, assembler, pictures: { a, b, c }, shots, deps: { ...backend, assembler } }
}

// ---- pictures -------------------------------------------------------------------

test('a picture can be asked for with a clear background, from a model that can leave one', async () => {
  const { creations, registry } = testBackend()
  const opaque = { ...(registry.model('mock/image') as ImageModel), id: 'mock/opaque', transparent: false }
  registry.register(registry.providerFor(opaque), [opaque])

  assert.equal(creations.quote('mock/image', imageParams({ aspectRatio: '3:4', transparent: true })).credits, 2)
  assert.throws(() => creations.quote('mock/opaque', imageParams({ transparent: true })), /cannot leave the background clear/)

  const bodies: Record<string, unknown>[] = []
  const provider = new OpenRouterProvider({
    apiKey: 'test',
    fetch: (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ data: [{ b64_json: 'AA==' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch,
  })
  const model = { kind: 'image', id: 'x/y', vendor: 'openrouter' } as ImageModel
  await provider.submit({ model, params: imageParams({ transparent: true }), references: [], firstFrame: null, lastFrame: null })
  await provider.submit({ model, params: imageParams(), references: [], firstFrame: null, lastFrame: null })

  assert.deepEqual([bodies[0]?.['background'], bodies[0]?.['output_format']], ['transparent', 'png'])
  assert.deepEqual([bodies[1]?.['background'], bodies[1]?.['output_format']], [undefined, undefined])
})

// ---- boards ---------------------------------------------------------------------

test('a board becomes one clip per shot, with the pictures and words each was given', async () => {
  const { deps, shots, pictures } = boardBackend()
  const plan = await planBoard(deps, { videoModel: 'mock/video', aspectRatio: '3:4', style: 'Ink figures over a photograph.', shots })

  assert.deepEqual(plan.shots.map((shot) => [shot.id, shot.kind, shot.join, shot.params.durationS]), [
    ['01', 'hold', 'cut', 4],
    ['02', 'hold', 'cut', 6],
    ['03', 'travel', 'fade', 6],
  ])
  assert.deepEqual([plan.shots[1]?.params.firstFrameAssetId, plan.shots[1]?.params.lastFrameAssetId], [pictures.a, pictures.b])
  assert.equal(plan.shots[0]?.params.lastFrameAssetId, null)
  assert.equal(plan.shots[0]?.params.prompt, 'The small one blinks. Ink figures over a photograph.')
  assert.equal(plan.credits, 12 + 18 + 18)
  // Only the last join fades.
  assert.equal(plan.seconds, 16 - CROSSFADE_S)
})

test('a board is refused when a shot cannot be made, and says which', async () => {
  const { deps, shots, registry } = boardBackend()
  const firstOnly = { ...(registry.model('mock/video') as VideoModel), id: 'mock/first-only', lastFrame: false }
  registry.register(registry.providerFor(firstOnly), [firstOnly])

  await assert.rejects(planBoard(deps, { videoModel: 'mock/first-only', shots }), /Shot 02: .*cannot end on an image/)
  await assert.rejects(planBoard(deps, { videoModel: 'mock/video', shots: [...shots, { ...(shots[0] as ShotInput) }] }), /01 is used more than once/)
  // One shot on another model does not stop the rest.
  const plan = await planBoard(deps, { videoModel: 'mock/video', shots: [{ ...(shots[0] as ShotInput), model: 'mock/first-only' }, ...shots.slice(1)] })
  assert.deepEqual(plan.shots.map((shot) => shot.model), ['mock/first-only', 'mock/video', 'mock/video'])
})

test('shots are joined with a cut or a fade as each asks, and made once', async () => {
  const { deps, shots, credits, assembler } = boardBackend()
  const plan = await planBoard(deps, { videoModel: 'mock/video', shots })

  const first = await renderBoard(deps, plan)
  assert.equal(first.credits, plan.credits)
  assert.ok(first.finalAssetId)
  assert.deepEqual(assembler.asked, [{ crossfadeS: CROSSFADE_S, cuts: [true, false] }])

  const balance = credits.balance()
  const again = await renderBoard(deps, plan)
  assert.equal(credits.balance(), balance)
  assert.equal(again.finalAssetId, first.finalAssetId)
})

test('a few shots can be tried on their own, and nothing is joined', async () => {
  const { deps, shots, assembler } = boardBackend()
  const plan = await planBoard(deps, { videoModel: 'mock/video', shots })

  const trial = await renderBoard(deps, plan, { only: ['02'] })
  assert.deepEqual(trial.results.map((result) => [result.step.label, result.status]), [['shot 02', 'done']])
  assert.equal(trial.credits, 18)
  assert.equal(trial.finalAssetId, null)
  assert.equal(assembler.asked.length, 0)
  await assert.rejects(renderBoard(deps, plan, { only: ['09'] }), /No shot is called 09/)

  // The trial's clip is the film's clip: the whole board then pays only for the other two.
  assert.equal((await renderBoard(deps, plan)).credits, 12 + 18)
})

// ---- with ffmpeg ----------------------------------------------------------------

test('a cut keeps every frame and a fade shares some, in one film', { skip: !ffmpegAvailable() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-board-'))
  const frame = { width: 96, height: 128 }
  const paths = await Promise.all(
    ['ff0000', '00ff00', '0000ff'].map(async (color) => {
      const path = join(dir, `${color}.mp4`)
      writeFileSync(path, (await colorClip(color, 2, frame)).bytes)
      return path
    }),
  )
  const film = join(dir, 'film.mp4')
  writeFileSync(film, (await new FfmpegAssembler().concat(paths, frame, { crossfadeS: 0.5, cuts: [true, false] })).bytes)

  const measure = await measureClip(film, { first: paths[0], last: paths[2] })
  // Three 48-frame clips, each without its last frame; the second join shares a 12-frame fade.
  assert.equal(measure.frames, 47 + 47 + 47 - 12)
  assert.ok((measure.startOff as number) < 1 && (measure.endOff as number) < 1)
  assert.ok(measure.jump > 8, 'the cut is a cut')
  assert.ok(Math.abs(measure.jumpAtS - 47 / 24) < 0.1, 'and it is where the first clip ends')
})

test('a figure drawn on paper is laid over a photograph, which keeps its pixels', { skip: !ffmpegAvailable() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-compose-test-'))
  const photo = join(dir, 'photo.png')
  const clip = join(dir, 'blue.mp4')
  writeFileSync(clip, (await colorClip('0000ff', 1, { width: 200, height: 400 })).bytes)
  writeFileSync(photo, (await fitPicture(clip, { width: 200, height: 400 })).bytes)
  // A red figure, 40 wide and 100 tall, with an eye the colour of the paper, on off-white paper with one stray speck far from it.
  const figure = join(dir, 'figure.png')
  await ffmpeg(['-f', 'lavfi', '-i', 'color=c=0xF2F0EA:s=300x300', '-vf', 'drawbox=x=130:y=100:w=40:h=100:color=red:t=fill,drawbox=x=145:y=140:w=10:h=10:color=0xF2F0EA:t=fill,drawbox=x=5:y=5:w=2:h=2:color=black:t=fill', '-frames:v', '1', figure])

  const out = join(dir, 'out.png')
  const frame = { width: 200, height: 400 }
  writeFileSync(out, (await composePicture(photo, frame, [{ path: figure, x: 0.5, y: 0.9, height: 0.5 }])).bytes)

  const pixel = (x: number, y: number) => [...execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-vf', `crop=1:1:${x}:${y}`, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'])]
  const isRed = ([r, g, b]: number[]) => (r as number) > 200 && (g as number) < 60 && (b as number) < 60
  const isBlue = ([r, g, b]: number[]) => (r as number) < 60 && (g as number) < 60 && (b as number) > 200
  // Half the frame tall is 200 px, so the figure spans y 160 to 360 and is about 80 px wide around x 100.
  assert.ok(isRed(pixel(100, 260)), 'the figure stands where it was put, at the size asked')
  assert.ok(isRed(pixel(100, 180)) && isRed(pixel(100, 340)), 'from its head to its foot')
  assert.ok(isBlue(pixel(100, 140)) && isBlue(pixel(100, 380)), 'and no further')
  assert.ok(isBlue(pixel(40, 260)) && isBlue(pixel(160, 260)), 'the paper around it is gone')
  assert.ok(pixel(100, 250).every((value) => value > 220), 'paper closed in by the figure, the white of an eye, stays')
  assert.ok(isBlue(pixel(10, 10)), 'the photograph is untouched elsewhere')

  // Mist: a white cloud with a half-bright wisp beside it, on dark paper. Together they fill the frame's width.
  const cloud = join(dir, 'cloud.png')
  await ffmpeg(['-f', 'lavfi', '-i', 'color=c=0x202020:s=300x300', '-vf', 'drawbox=x=100:y=100:w=50:h=100:color=white:t=fill,drawbox=x=150:y=100:w=50:h=100:color=0x808080:t=fill', '-frames:v', '1', cloud])
  writeFileSync(out, (await composePicture(photo, frame, [{ path: cloud, x: 0.5, y: 0.9, height: 0.5, mist: true }])).bytes)
  const [wr, wg, wb] = pixel(150, 260) as [number, number, number]
  assert.ok(wr > 60 && wr < 160 && wg > 60 && wg < 160 && wb > 200, `a thin wisp lets the photograph show through it (got ${[wr, wg, wb]})`)
  assert.ok(pixel(50, 260).every((value) => value > 230), 'and thick cloud is white')

  await assert.rejects(composePicture(photo, frame, [{ path: photo, x: 0.5, y: 0.5, height: 0.2 }]), /all background/)
  await assert.rejects(composePicture(photo, frame, [], { x: 0.8, y: 0, width: 0.5 }), /does not fit inside/)
})
