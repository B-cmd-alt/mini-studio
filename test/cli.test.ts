import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { colorClip, ffmpegAvailable } from '../src/workflows/ffmpeg.ts'

// These run the real command in a child process, against the mock vendor and
// the offline planner, with a throwaway home folder per test.

function cli(home: string) {
  return (...args: string[]) => {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/cli/main.ts', ...args], {
      encoding: 'utf8',
      env: { ...process.env, STUDIO_HOME: home, STUDIO_VENDOR: 'mock' },
    })
    return { code: result.status, out: result.stdout, err: result.stderr, json: () => JSON.parse(result.stdout) }
  }
}

const freshHome = (): string => mkdtempSync(join(tmpdir(), 'studio-cli-'))

test('model list prints the catalog and --json gives the same data as JSON', () => {
  const studio = cli(freshHome())

  assert.match(studio('model', 'list').out, /mock\/video\s+video\s+720p \$0\.03\/s/)
  const models = studio('model', 'list', '--kind', 'video', '--json').json() as { id: string; kind: string }[]
  assert.ok(models.length > 0 && models.every((model) => model.kind === 'video'))
})

test('a bad request exits non-zero with the reason on stderr and nothing on stdout', () => {
  const studio = cli(freshHome())

  const plain = studio('generate', 'video', 'a tortoise walks', '--model', 'mock/video', '--duration', '5')
  assert.equal(plain.code, 1)
  assert.equal(plain.out, '')
  assert.match(plain.err, /^error: mock\/video cannot run this request: duration 5s is not supported \(use 4, 6, 8\)/)

  const asJson = studio('generate', 'video', 'a tortoise walks', '--model', 'mock/video', '--duration', '5', '--json')
  assert.equal(JSON.parse(asJson.err).error.code, 'invalid_params')
  assert.equal(studio('nonsense').code, 1)
})

test('--dry-run quotes the request and creates nothing', () => {
  const studio = cli(freshHome())

  const dry = studio('generate', 'video', 'a tortoise walks', '--model', 'mock/video', '--duration', '8', '--dry-run', '--json').json()
  assert.equal(dry.quote.credits, 24)
  assert.deepEqual(studio('creation', 'list', '--json').json(), [])
  assert.equal(studio('account', '--json').json().balance, 1000)
})

test('--async returns at once and creation wait picks the job up in a later process', () => {
  const studio = cli(freshHome())

  const submitted = studio('generate', 'video', 'a tortoise walks', '--model', 'mock/video', '--async', '--json').json()
  assert.equal(submitted.status, 'running')
  assert.equal(submitted.file, null)

  const done = studio('creation', 'wait', submitted.id, '--json').json()
  assert.equal(done.status, 'succeeded')
  assert.equal(done.credits, 12)
  assert.ok(existsSync(done.file))
})

test('a film goes from idea to final cut, and an edit re-renders one shot', () => {
  const studio = cli(freshHome())

  const film = studio('film', 'plan', 'A cat and a dog meet a new cat', '--shots', '3', '--json').json()
  assert.equal(film.shots.length, 3)
  assert.equal(film.quoteCredits, 48)

  const refused = studio('film', 'render', film.id, '--json').json()
  assert.equal(refused.rendered, false, 'without --yes the quote is shown and nothing is spent')
  assert.equal(studio('account', '--json').json().balance, 1000)

  const rendered = studio('film', 'render', film.id, '--yes', '--json')
  assert.equal(rendered.code, 0)
  assert.equal(rendered.json().report.complete, true)
  assert.match(rendered.err, /done\s+Shot 3 clip \(4s\)/, 'progress goes to stderr')

  const edit = studio('film', 'shot', film.id, '2', '--description', 'The hero trips over a bucket.', '--json').json()
  assert.deepEqual(edit.stale, ['Shot 2 key picture', 'Shot 2 clip (4s)'])
  assert.equal(edit.credits, 14)

  const again = studio('film', 'render', film.id, '--yes', '--json').json()
  assert.equal(again.report.results.length, 2)
  assert.equal(studio('account', '--json').json().balance, 1000 - 48 - 14)
})

test('clip join makes one film from clips made anywhere, cutting unless a clip is named to fade in', { skip: !ffmpegAvailable() }, async () => {
  const home = freshHome()
  const studio = cli(home)
  const clips = await Promise.all(
    ['ff0000', '00ff00', '0000ff'].map(async (color) => {
      const path = join(home, `${color}.mp4`)
      writeFileSync(path, (await colorClip(color, 1, { width: 96, height: 128 })).bytes)
      return path
    }),
  )
  const film = join(home, 'out', 'film.mp4')

  const joined = studio('clip', 'join', ...clips, '--fade', '3', '-o', film, '--json').json() as { clips: number; fades: number; width: number; height: number }
  assert.deepEqual(joined, { file: film, clips: 3, fades: 1, width: 96, height: 128 })
  const measure = studio('clip', 'check', film, '--image', clips[0] as string, '--last-image', clips[2] as string, '--json').json() as { frames: number; startOff: number; endOff: number; jump: number }
  // Three 24-frame clips, each without its last frame; the fade into the third takes its own length off.
  assert.ok(measure.frames < 69 && measure.frames > 55, `the fade shortens the film (${measure.frames} frames)`)
  assert.ok(measure.startOff < 1 && measure.endOff < 1, 'it starts on the first clip and ends on the last')
  assert.ok(measure.jump > 10, 'red to green is a cut')

  const first = studio('clip', 'join', ...clips, '--fade', '1', '-o', film)
  assert.equal(first.code, 1)
  assert.match(first.err, /the first clip has nothing to fade in from/)
  assert.match(studio('clip', 'join', clips[0] as string, '-o', film).err, /at least two clips/)
})
