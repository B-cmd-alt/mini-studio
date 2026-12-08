import assert from 'node:assert/strict'
import { test } from 'node:test'
import { StudioError } from '../src/util/errors.ts'
import { TransientError } from '../src/vendors/http.ts'
import { imageParams, testBackend, videoParams } from './helpers.ts'

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (err) {
    if (err instanceof StudioError) return err.code
    throw err
  }
  return 'no error'
}

test('an image is made in one step and charged its quoted price', async () => {
  const { creations, credits, store } = testBackend()

  const creation = await creations.generate({ modelId: 'mock/image', params: imageParams() })

  assert.equal(creation.status, 'succeeded')
  assert.equal(creation.attempts, 1)
  assert.equal(store.getAsset(creation.assetId as string).kind, 'image')
  assert.equal(creation.quotedCredits, 2)
  assert.equal(credits.balance(), 998)
})

test('a video is submitted, polled until done, then charged', async () => {
  const { creations, credits, store } = testBackend({ mock: { pollsUntilDone: 3 } })

  const queued = creations.create({ modelId: 'mock/video', params: videoParams({ durationS: 8 }) })
  assert.equal(queued.status, 'queued')
  assert.equal(credits.balance(), 1000 - 24, 'the credits are held as soon as the request is accepted')

  const submitted = await creations.advance(queued.id)
  assert.equal(submitted.status, 'running')
  assert.ok(submitted.vendorJobId)

  const done = await creations.wait(queued.id)
  assert.equal(done.status, 'succeeded')
  assert.equal(store.getAsset(done.assetId as string).kind, 'video')
  assert.equal(credits.balance(), 1000 - 24)
})

test('a request the model cannot run is refused before anything is charged, and says what is allowed', () => {
  const { creations, credits, store } = testBackend()

  assert.throws(
    () => creations.create({ modelId: 'mock/video', params: videoParams({ durationS: 5, resolution: '480p' }) }),
    (err: unknown) => {
      assert.ok(err instanceof StudioError)
      assert.equal(err.code, 'invalid_params')
      assert.match(err.message, /duration 5s is not supported \(use 4, 6, 8\)/)
      assert.match(err.message, /resolution 480p is not supported \(use 720p, 1080p\)/)
      return true
    },
  )
  assert.equal(codeOf(() => creations.create({ modelId: 'mock/video', params: imageParams() })), 'invalid_params')
  assert.equal(codeOf(() => creations.create({ modelId: 'nope/model', params: imageParams() })), 'unknown_model')
  assert.equal(credits.balance(), 1000)
  assert.equal(store.listCreations().length, 0)
})

test('a failure the vendor calls retryable is tried again and charged once', async () => {
  const { creations, credits, mock, store } = testBackend()
  mock.failNext(2, { error: 'upstream overloaded', retryable: true })

  const creation = await creations.generate({ modelId: 'mock/image', params: imageParams() })

  assert.equal(creation.status, 'succeeded')
  assert.equal(creation.attempts, 3)
  assert.equal(mock.submitted.length, 3)
  assert.equal(credits.balance(), 998)
  assert.deepEqual(
    store.ledgerFor(creation.id).map((entry) => entry.type),
    ['reserve', 'settle'],
  )
})

test('a final failure gives the credits back', async () => {
  const { creations, credits, mock } = testBackend()
  mock.failNext(1, { error: 'content policy', retryable: false })

  const creation = await creations.generate({ modelId: 'mock/video', params: videoParams() })

  assert.equal(creation.status, 'failed')
  assert.equal(creation.error, 'content policy')
  assert.equal(creation.attempts, 1)
  assert.equal(credits.balance(), 1000)
})

test('retries stop after three attempts', async () => {
  const { creations, credits, mock } = testBackend()
  mock.failNext(5, { error: 'upstream overloaded', retryable: true })

  const creation = await creations.generate({ modelId: 'mock/image', params: imageParams() })

  assert.equal(creation.status, 'failed')
  assert.equal(creation.attempts, 3)
  assert.equal(credits.balance(), 1000)
})

test('a vendor that cannot be reached leaves the creation open, then fails it after three tries', async () => {
  const { creations, credits, mock } = testBackend()
  mock.submit = async () => {
    throw new TransientError('connection reset')
  }

  const queued = creations.create({ modelId: 'mock/image', params: imageParams() })
  const first = await creations.advance(queued.id)
  assert.equal(first.status, 'running')
  assert.equal(first.vendorJobId, null)
  assert.equal(first.error, 'connection reset')

  const last = await creations.wait(queued.id)
  assert.equal(last.status, 'failed')
  assert.equal(last.attempts, 3)
  assert.equal(credits.balance(), 1000)
})

test('the same idempotency key returns the first creation instead of charging twice', async () => {
  const { creations, credits, mock } = testBackend()
  const input = { modelId: 'mock/image', params: imageParams(), idempotencyKey: 'shot-1:keyframe:abc' }

  const first = await creations.generate(input)
  const second = await creations.generate(input)

  assert.equal(second.id, first.id)
  assert.equal(mock.submitted.length, 1)
  assert.equal(credits.balance(), 998)
})

test('a failed creation releases its key so the work can be requested again', async () => {
  const { creations, mock } = testBackend()
  const input = { modelId: 'mock/image', params: imageParams(), idempotencyKey: 'shot-1:keyframe:abc' }
  mock.failNext(1, { error: 'content policy', retryable: false })

  const failed = await creations.generate(input)
  const retried = await creations.generate(input)

  assert.equal(failed.status, 'failed')
  assert.equal(retried.status, 'succeeded')
  assert.notEqual(retried.id, failed.id)
})

test('a request larger than the balance is refused', () => {
  const { creations, store } = testBackend({ credits: 10 })

  assert.equal(
    codeOf(() => creations.create({ modelId: 'mock/video', params: videoParams({ durationS: 8 }) })),
    'insufficient_credits',
  )
  assert.equal(store.listCreations().length, 0, 'a refused request leaves no creation behind')
})

test('waiting gives up after the timeout but the job carries on and can be picked up', async () => {
  const { creations } = testBackend({ mock: { pollsUntilDone: 2 } })
  const queued = creations.create({ modelId: 'mock/video', params: videoParams() })

  await assert.rejects(creations.wait(queued.id, { timeoutMs: 0 }), (err: unknown) => {
    return err instanceof StudioError && err.code === 'timeout'
  })

  const done = await creations.wait(queued.id)
  assert.equal(done.status, 'succeeded')
})

test('recover finishes whatever an earlier process left open', async () => {
  const { creations, store } = testBackend()
  const a = creations.create({ modelId: 'mock/video', params: videoParams() })
  const b = creations.create({ modelId: 'mock/image', params: imageParams() })
  await creations.advance(a.id)
  assert.equal(store.listOpenCreations().length, 2)

  const recovered = await creations.recover()

  assert.deepEqual(recovered.map((c) => c.status).sort(), ['succeeded', 'succeeded'])
  assert.deepEqual(recovered.map((c) => c.id).sort(), [a.id, b.id].sort())
  assert.equal(store.listOpenCreations().length, 0)
})

test('canceling returns the hold and a final creation cannot change again', async () => {
  const { creations, credits } = testBackend()
  const queued = creations.create({ modelId: 'mock/video', params: videoParams() })

  const canceled = creations.cancel(queued.id)
  assert.equal(canceled.status, 'canceled')
  assert.equal(credits.balance(), 1000)

  const after = await creations.advance(queued.id)
  assert.equal(after.status, 'canceled')
  assert.equal(creations.cancel(queued.id).status, 'canceled')
  assert.equal(credits.balance(), 1000)
})
