import assert from 'node:assert/strict'
import { test } from 'node:test'
import { quoteCredits, usdToCredits } from '../src/jobs/credits.ts'
import { MOCK_MODELS, OPENROUTER_MODELS } from '../src/vendors/catalog.ts'
import type { Model } from '../src/vendors/types.ts'
import { imageParams, testBackend, videoParams } from './helpers.ts'

const model = (id: string): Model => {
  const found = [...MOCK_MODELS, ...OPENROUTER_MODELS].find((m) => m.id === id)
  assert.ok(found, `no model ${id}`)
  return found
}

test('dollars become credits rounded up, without float noise adding a credit', () => {
  assert.equal(usdToCredits(0.12), 12)
  assert.equal(usdToCredits(0.03 * 4), 12)
  assert.equal(usdToCredits(0.018), 2)
  assert.equal(usdToCredits(0.1201), 13)
  assert.equal(usdToCredits(0), 0)
})

test('video is priced per second by resolution and audio', () => {
  const veo = model('google/veo-3.1-lite')
  assert.equal(quoteCredits(veo, videoParams({ durationS: 4 })), 12)
  assert.equal(quoteCredits(veo, videoParams({ durationS: 8, audio: true })), 40)
  assert.equal(quoteCredits(veo, videoParams({ durationS: 6, resolution: '1080p' })), 30)
  assert.equal(quoteCredits(model('bytedance-seed/seedream-5-0-flash'), imageParams()), 2)
})

test('settling charges the real cost and returns the rest of the hold', () => {
  const { credits, creations, store } = testBackend()
  const creation = creations.create({ modelId: 'mock/video', params: videoParams({ durationS: 8 }) })
  assert.equal(credits.balance(), 976)

  credits.settle(creation.id, 20)

  assert.equal(credits.balance(), 980)
  assert.equal(creations.charged(creation.id), 20)
  assert.deepEqual(
    store.ledgerFor(creation.id).map((entry) => [entry.type, entry.amount]),
    [
      ['reserve', -24],
      ['settle', 4],
    ],
  )
})

test('settle and refund are each applied once, however often they are called', () => {
  const { credits, creations } = testBackend()
  const a = creations.create({ modelId: 'mock/video', params: videoParams() })
  const b = creations.create({ modelId: 'mock/video', params: videoParams() })

  credits.settle(a.id, 12)
  credits.settle(a.id, 12)
  credits.refund(a.id)
  assert.equal(credits.balance(), 1000 - 12 - 12, 'a settled creation cannot also be refunded')

  credits.refund(b.id)
  credits.refund(b.id)
  credits.settle(b.id, 12)
  assert.equal(credits.balance(), 1000 - 12)
})

test('a project cannot spend past the budget the user approved', async () => {
  const { creations, store } = testBackend()
  const at = new Date().toISOString()
  store.insertProject({
    id: 'prj_test',
    title: 'Test',
    brief: '',
    mode: 'guide',
    style: '',
    aspectRatio: '16:9',
    resolution: '720p',
    audio: false,
    imageModel: 'mock/image',
    videoModel: 'mock/video',
    budgetCredits: 14,
    finalAssetId: null,
    finalHash: null,
    createdAt: at,
    updatedAt: at,
  })

  const first = await creations.generate({ modelId: 'mock/video', params: videoParams(), projectId: 'prj_test' })
  assert.equal(first.status, 'succeeded')
  assert.equal(store.projectSpend('prj_test'), 12)

  assert.throws(
    () => creations.create({ modelId: 'mock/video', params: videoParams(), projectId: 'prj_test' }),
    /needs 12 credits and the project has 2 left of the 14 approved/,
  )
  const image = await creations.generate({ modelId: 'mock/image', params: imageParams(), projectId: 'prj_test' })
  assert.equal(image.status, 'succeeded')
})
