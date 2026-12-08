import assert from 'node:assert/strict'
import { test } from 'node:test'
import { StudioError } from '../src/util/errors.ts'
import { planFilm } from '../src/workflows/director.ts'
import { addShot, editCharacter, editProject, editShot, filmProblems, removeShot, setReference } from '../src/workflows/edits.ts'
import { approveFilm, loadFilm, pendingSteps, quoteFilm, renderFilm, shotStates, stepKey } from '../src/workflows/film.ts'
import { BRIEF, filmBackend, PLAN_REPLIES, SCRIPT, SHOTS } from './helpers.ts'

async function plannedFilm(options: Parameters<typeof filmBackend>[0] = {}) {
  const backend = filmBackend(options)
  const { film } = await planFilm(backend.deps, BRIEF)
  return { ...backend, projectId: film.project.id }
}

async function renderedFilm() {
  const backend = await plannedFilm()
  approveFilm(backend.deps, backend.projectId)
  await renderFilm(backend.deps, backend.projectId)
  return backend
}

const labels = (steps: { label: string }[]): string[] => steps.map((step) => step.label)

test('planning saves a project with script, cast, locations and shots, and costs no credits', async () => {
  const { store, credits, chat, projectId } = await plannedFilm()
  const film = loadFilm(store, projectId)

  assert.equal(film.project.title, 'The Tortoise and the Hare')
  assert.equal(film.project.style, SCRIPT.style)
  assert.equal(film.script?.version, 1)
  assert.deepEqual(film.characters.map((c) => c.name), ['Tortoise', 'Hare'])
  assert.deepEqual(film.locations.map((l) => l.name), ['Forest path', 'Finish line'])
  assert.deepEqual(film.shots.map((s) => [s.idx, s.durationS, s.characterIds.length]), [[1, 4, 2], [2, 6, 1], [3, 4, 1]])
  assert.equal(credits.balance(), 1000)

  // The storyboard request only allows names from the script and durations the video model can make.
  const schema = JSON.stringify(chat.requests[1]?.json?.schema)
  assert.match(schema, /"enum":\["Forest path","Finish line"\]/)
  assert.match(schema, /"enum":\[4,6,8\]/)
})

test('a storyboard that names an unknown character is sent back once with the problem', async () => {
  const bad = { shots: [{ ...SHOTS[0], characters: ['Fox'] }] }
  const { chat, store, projectId } = await plannedFilm({
    replies: [JSON.stringify(SCRIPT), JSON.stringify(bad), JSON.stringify({ shots: SHOTS }), JSON.stringify({ shots: SHOTS })],
  })

  assert.equal(chat.requests.length, 4)
  const repair = chat.requests[2]?.messages.at(-1)
  assert.ok(repair?.role === 'user' && typeof repair.content === 'string')
  assert.match(repair.content, /did not match the required shape/)
  assert.equal(loadFilm(store, projectId).shots.length, 3)
})

test('the quote lists every step with its price before anything is spent', async () => {
  const { deps, projectId, credits } = await plannedFilm()

  const quote = quoteFilm(deps, projectId)

  assert.deepEqual(labels(quote.steps), [
    'Reference: Tortoise',
    'Reference: Hare',
    'Reference: Forest path',
    'Reference: Finish line',
    'Shot 1 key picture',
    'Shot 2 key picture',
    'Shot 3 key picture',
    'Shot 1 clip (4s)',
    'Shot 2 clip (6s)',
    'Shot 3 clip (4s)',
  ])
  assert.equal(quote.credits, 7 * 2 + 12 + 18 + 12)
  assert.equal(quote.totalSeconds, 14)
  assert.equal(quote.approved, false)
  assert.equal(credits.balance(), 1000)
})

test('rendering is refused until the user approves the quote', async () => {
  const { deps, projectId, mock } = await plannedFilm()

  await assert.rejects(renderFilm(deps, projectId), (err: unknown) => {
    return err instanceof StudioError && err.code === 'not_approved'
  })
  assert.equal(mock.submitted.length, 0)
})

test('an approved film renders every step once and joins the clips', async () => {
  const { deps, projectId, credits, mock, store, assembler } = await plannedFilm()
  const quote = approveFilm(deps, projectId)
  assert.equal(quote.approved, true)

  const report = await renderFilm(deps, projectId)

  assert.equal(report.complete, true)
  assert.equal(report.results.length, 10)
  assert.ok(report.results.every((result) => result.status === 'done'))
  assert.equal(report.credits, 56)
  assert.equal(credits.balance(), 1000 - 56)
  assert.equal(mock.submitted.length, 10)
  assert.equal(store.getAsset(report.finalAssetId as string).kind, 'video')
  assert.ok(shotStates(loadFilm(store, projectId)).every((s) => s.keyframe === 'ready' && s.clip === 'ready'))

  // The key picture of a shot is drawn from the references of its place and its cast, and the clip starts from it.
  const shot1 = mock.submitted.find((r) => r.params.prompt.includes('laughs at the tortoise') && r.params.kind === 'image')
  assert.equal(shot1?.references.length, 3)
  const clip1 = mock.submitted.find((r) => r.params.kind === 'video' && r.params.prompt.includes('laughs at the tortoise'))
  assert.ok(clip1?.firstFrame)

  // Rendering again finds nothing stale: no vendor calls, no charge, no new cut.
  const again = await renderFilm(deps, projectId)
  assert.equal(again.results.length, 0)
  assert.equal(again.finalAssetId, report.finalAssetId)
  assert.equal(mock.submitted.length, 10)
  assert.equal(assembler.calls, 1)
  assert.equal(credits.balance(), 1000 - 56)
})

test('editing one shot makes only that shot stale', async () => {
  const { deps, projectId, mock, store, credits } = await renderedFilm()
  const before = loadFilm(store, projectId)

  editShot(deps, projectId, 2, { description: 'The hare yawns, lies down under a tree and falls asleep.' })

  const quote = quoteFilm(deps, projectId)
  assert.deepEqual(labels(quote.steps), ['Shot 2 key picture', 'Shot 2 clip (6s)'])
  assert.equal(quote.credits, 2 + 18)
  assert.equal(quote.approved, false, 'the earlier approval does not cover new spending')
  assert.deepEqual(shotStates(loadFilm(store, projectId)).map((s) => s.clip), ['ready', 'stale', 'ready'])

  approveFilm(deps, projectId)
  const report = await renderFilm(deps, projectId)

  assert.deepEqual(labels(report.results.map((r) => r.step)), ['Shot 2 key picture', 'Shot 2 clip (6s)'])
  assert.equal(mock.submitted.length, 12)
  assert.equal(credits.balance(), 1000 - 56 - 20)
  const after = loadFilm(store, projectId)
  assert.equal(after.shots[0]?.clipAssetId, before.shots[0]?.clipAssetId)
  assert.notEqual(after.shots[1]?.clipAssetId, before.shots[1]?.clipAssetId)
  assert.equal(after.shots[2]?.clipAssetId, before.shots[2]?.clipAssetId)
  assert.notEqual(after.project.finalAssetId, before.project.finalAssetId)
})

test('changing a character re-renders that character and every shot it is in', async () => {
  const { deps, projectId } = await renderedFilm()

  editCharacter(deps, projectId, 'hare', { description: 'a tall white hare with long ears and a yellow vest' })

  assert.deepEqual(labels(quoteFilm(deps, projectId).steps), [
    'Reference: Hare',
    'Shot 1 key picture',
    'Shot 2 key picture',
    'Shot 1 clip (4s)',
    'Shot 2 clip (6s)',
  ])
})

test('changing only the length of a shot keeps its key picture', async () => {
  const { deps, projectId } = await renderedFilm()

  editShot(deps, projectId, 3, { durationS: 8 })

  assert.deepEqual(labels(quoteFilm(deps, projectId).steps), ['Shot 3 clip (8s)'])
  assert.throws(() => editShot(deps, projectId, 3, { durationS: 5 }), /cannot make a 5s clip \(use 4, 6, 8\)/)
})

test('adding and removing shots keeps the numbering and leaves other shots alone', async () => {
  const { deps, projectId, store } = await renderedFilm()

  addShot(deps, projectId, { location: 'Finish line', characters: ['Tortoise', 'Hare'], description: 'The hare arrives too late.', durationS: 4 }, 3)
  assert.deepEqual(loadFilm(store, projectId).shots.map((s) => s.description.slice(0, 12)), [
    'The hare lau', 'The hare lie', 'The hare arr', 'The tortoise',
  ])
  assert.deepEqual(labels(quoteFilm(deps, projectId).steps), ['Shot 3 key picture', 'Shot 3 clip (4s)'])

  removeShot(deps, projectId, 1)
  assert.deepEqual(loadFilm(store, projectId).shots.map((s) => s.idx), [1, 2, 3])
  assert.deepEqual(labels(quoteFilm(deps, projectId).steps), ['Shot 2 key picture', 'Shot 2 clip (4s)'])
  assert.throws(() => removeShot(deps, projectId, 9), /There is no shot 9/)
})

test('an uploaded reference is used as it is and never regenerated', async () => {
  const { deps, projectId, assets, mock } = await plannedFilm()
  const upload = assets.save({ bytes: new TextEncoder().encode('my tortoise drawing'), mime: 'image/png' }, 'upload')

  setReference(deps, projectId, 'character', 'Tortoise', upload.id)

  assert.ok(!labels(quoteFilm(deps, projectId).steps).includes('Reference: Tortoise'))
  approveFilm(deps, projectId)
  await renderFilm(deps, projectId)
  const shot3 = mock.submitted.find((r) => r.params.kind === 'image' && r.params.prompt.includes('walks through the ribbon'))
  assert.ok(shot3?.references.some((media) => new TextDecoder().decode(media.bytes) === 'my tortoise drawing'))
})

test('when a reference fails, what depends on it is skipped and a second render finishes the job', async () => {
  const { deps, projectId, mock, credits } = await plannedFilm()
  approveFilm(deps, projectId)
  mock.failNext(1, { error: 'content policy', retryable: false })

  const first = await renderFilm(deps, projectId, { concurrency: 1 })

  const byStatus = (status: string): string[] => labels(first.results.filter((r) => r.status === status).map((r) => r.step))
  assert.deepEqual(byStatus('failed'), ['Reference: Tortoise'])
  assert.deepEqual(byStatus('skipped'), ['Shot 1 key picture', 'Shot 3 key picture', 'Shot 1 clip (4s)', 'Shot 3 clip (4s)'])
  assert.equal(first.complete, false)
  assert.equal(first.results.find((r) => r.status === 'skipped')?.error, 'waiting on the reference for Tortoise')

  const second = await renderFilm(deps, projectId)

  assert.equal(second.complete, true)
  assert.equal(second.results.length, 5)
  assert.equal(credits.balance(), 1000 - 56, 'the failed attempt cost nothing')
})

test('a step that was paid for before a crash is found again, not paid for twice', async () => {
  const { deps, projectId, creations, mock, store } = await plannedFilm()
  approveFilm(deps, projectId)
  const step = pendingSteps(loadFilm(store, projectId), deps.registry).find((s) => s.label === 'Reference: Hare')
  assert.ok(step)
  // The creation finished, but the process died before the character row was updated.
  await creations.generate({
    modelId: step.modelId,
    params: { kind: 'image', prompt: 'x', aspectRatio: '16:9', referenceAssetIds: [] },
    projectId,
    idempotencyKey: stepKey(step),
  })
  assert.equal(mock.submitted.length, 1)
  assert.equal(quoteFilm(deps, projectId).credits, 54, 'the quote does not count the paid step again')

  const report = await renderFilm(deps, projectId)

  assert.equal(report.complete, true)
  assert.equal(mock.submitted.length, 10, 'nine more requests, not ten')
})

test('settings the models cannot honor are refused with the reason', async () => {
  const { deps, projectId } = await plannedFilm()

  assert.throws(() => editProject(deps, projectId, { resolution: '480p' }), /resolution 480p is not supported/)
  assert.deepEqual(filmProblems(deps, projectId), [])
  editProject(deps, projectId, { resolution: '1080p', audio: true })
  assert.equal(quoteFilm(deps, projectId).credits, 7 * 2 + (4 + 6 + 4) * 8)
})
