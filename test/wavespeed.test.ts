import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WAVESPEED_MODELS } from '../src/vendors/catalog.ts'
import { TransientError } from '../src/vendors/http.ts'
import type { VideoModel } from '../src/vendors/types.ts'
import { WaveSpeedProvider } from '../src/vendors/wavespeed.ts'
import { planReel } from '../src/workflows/reel.ts'
import { BytesAssembler, testBackend, videoParams } from './helpers.ts'

const BASE = 'https://vendor.test/api/v3'
const KLING = WAVESPEED_MODELS.find((model) => model.id === 'kwaivgi/kling-v4.0') as VideoModel
const MAGI = WAVESPEED_MODELS.find((model) => model.id === 'sand-ai/magi-2') as VideoModel
const picture = (name: string) => ({ bytes: new TextEncoder().encode(name), mime: 'image/png' })
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

interface Call {
  method: string
  url: string
  key: string | null
  body: unknown
}

/** A stand-in for the vendor: hands out upload places, takes jobs, and answers polls with whatever `job` says. */
function fakeVendor(job: () => Response = () => json({ code: 200, data: { status: 'processing' } })) {
  const calls: Call[] = []
  let uploads = 0
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const isJson = typeof init?.body === 'string'
    calls.push({
      method: init?.method ?? 'GET',
      url,
      key: new Headers(init?.headers).get('authorization'),
      body: isJson ? JSON.parse(init?.body as string) : init?.body,
    })
    if (url === `${BASE}/media/uploads`) {
      const n = ++uploads
      return json({
        code: 200,
        data: { download_url: `https://files.test/${n}.png`, upload: { method: 'PUT', url: `https://storage.test/put/${n}`, headers: { 'x-signed': 'yes' } } },
      })
    }
    if (url.startsWith('https://storage.test/put/')) return new Response(null, { status: 200 })
    if (url.startsWith(`${BASE}/predictions/`)) return job()
    if (url === 'https://files.test/out.mp4') return new Response(new Uint8Array([7, 7, 7]), { headers: { 'content-type': 'video/mp4' } })
    return json({ code: 200, data: { id: 'task_1', status: 'created' } })
  }
  const provider = new WaveSpeedProvider({ apiKey: 'secret', baseUrl: BASE, fetch: fetchImpl as typeof fetch, minPollMs: 0 })
  return { calls, provider, jobs: () => calls.filter((call) => call.method === 'POST' && !call.url.endsWith('/media/uploads')) }
}

test('pictures are uploaded once each, without the key, and the job is given their addresses', async () => {
  const { calls, provider, jobs } = fakeVendor()
  const params = videoParams({ aspectRatio: '3:4', durationS: 5 })
  const request = { model: KLING, params, references: [], firstFrame: picture('one'), lastFrame: picture('two') }

  assert.deepEqual(await provider.submit(request), { state: 'running', jobId: 'task_1' })
  await provider.submit({ ...request, lastFrame: null })

  const puts = calls.filter((call) => call.method === 'PUT')
  assert.equal(puts.length, 2, 'the second clip reuses the first picture')
  assert.ok(puts.every((call) => call.key === null), 'the storage host never sees the key')
  assert.equal(jobs()[0]?.url, `${BASE}/kwaivgi/kling-v4.0/image-to-video`)
  assert.equal(jobs()[0]?.key, 'Bearer secret')
  // 3:4 is a shape Kling only makes by following its first picture, and it has no sound switch.
  assert.deepEqual(jobs()[0]?.body, {
    prompt: params.prompt,
    image: 'https://files.test/1.png',
    last_image: 'https://files.test/2.png',
    duration: 5,
    resolution: '720p',
  })
  assert.deepEqual(jobs()[1]?.body, { prompt: params.prompt, image: 'https://files.test/1.png', duration: 5, resolution: '720p' })
})

test('each model is sent only the fields it has, on the endpoint for with or without a picture', async () => {
  const { provider, jobs } = fakeVendor()
  const params = videoParams({ resolution: '1080p', audio: true })

  await provider.submit({ model: MAGI, params, references: [], firstFrame: null, lastFrame: null })
  await provider.submit({ model: KLING, params, references: [], firstFrame: null, lastFrame: null })

  assert.equal(jobs()[0]?.url, `${BASE}/sand-ai/magi-2/text-to-video`)
  assert.deepEqual(jobs()[0]?.body, { prompt: params.prompt, duration: 4, aspect_ratio: '16:9', generate_audio: true })
  assert.deepEqual(jobs()[1]?.body, { prompt: params.prompt, duration: 4, aspect_ratio: '16:9', resolution: '1080p' })
})

test('a job is sent once: only a plain "slow down" is tried again', async () => {
  const request = { model: MAGI, params: videoParams({ resolution: '1080p' }), references: [], firstFrame: null, lastFrame: null }
  const answering = (respond: () => Promise<Response>) => new WaveSpeedProvider({ apiKey: 'secret', baseUrl: BASE, fetch: respond as typeof fetch })

  const refused = await answering(async () => json({ code: 401, message: 'Invalid API key' }, 401)).submit(request)
  assert.deepEqual(refused, { state: 'failed', error: '401: Invalid API key', retryable: false })

  const broken = await answering(async () => json({ code: 500, message: 'Internal error' }, 500)).submit(request)
  assert.equal(broken.state === 'failed' && broken.retryable, false)

  const lost = await answering(async () => Promise.reject(new Error('socket hang up'))).submit(request)
  assert.equal(lost.state === 'failed' && lost.retryable, false)
  assert.match(lost.state === 'failed' ? lost.error : '', /Not sent again/)

  await assert.rejects(answering(async () => json({}, 429)).submit(request), TransientError)
})

test('a poll reads the job: still going, done with the video, or ended badly', async () => {
  let answer = json({ code: 200, data: { id: 'task_1', status: 'processing' } })
  const { calls, provider } = fakeVendor(() => answer)

  assert.deepEqual(await provider.poll('task_1'), { state: 'running', jobId: 'task_1' })
  assert.equal(calls[0]?.url, `${BASE}/predictions/task_1/result`)

  answer = json({ code: 200, data: { status: 'completed', outputs: ['https://files.test/out.mp4'] } })
  const done = await provider.poll('task_1')
  assert.deepEqual(done, { state: 'succeeded', output: { bytes: new Uint8Array([7, 7, 7]), mime: 'video/mp4' }, costUsd: null })
  assert.equal(calls.at(-1)?.key, null, 'the finished file is fetched without the key')

  answer = json({ code: 200, data: { status: 'failed', error: 'The picture was rejected' } })
  assert.deepEqual(await provider.poll('task_1'), { state: 'failed', error: 'The picture was rejected', retryable: false })

  answer = json({ code: 500, message: 'Internal error' }, 500)
  await assert.rejects(provider.poll('task_1'), TransientError)
})

test('a job is not asked about more often than the vendor allows', async () => {
  let asked = 0
  const provider = new WaveSpeedProvider({
    apiKey: 'secret',
    baseUrl: BASE,
    fetch: (async () => {
      asked++
      return json({ code: 200, data: { status: 'processing' } })
    }) as typeof fetch,
  })

  await provider.poll('task_1')
  assert.deepEqual(await provider.poll('task_1'), { state: 'running', jobId: 'task_1' })
  await provider.poll('task_2')
  assert.equal(asked, 2)
})

test('a whole creation runs through the vendor and is charged what it was quoted', async () => {
  const backend = testBackend()
  let polls = 0
  const { provider } = fakeVendor(() =>
    ++polls < 2 ? json({ code: 200, data: { status: 'processing' } }) : json({ code: 200, data: { status: 'completed', outputs: ['https://files.test/out.mp4'] } }),
  )
  backend.registry.register(provider, WAVESPEED_MODELS)
  const photo = backend.assets.save(picture('one'), 'upload').id
  const params = videoParams({ aspectRatio: '3:4', durationS: 5, firstFrameAssetId: photo })

  // 5 s at $0.157 a second.
  assert.equal(backend.creations.quote(KLING.id, params).credits, 79)
  const creation = await backend.creations.generate({ modelId: KLING.id, params })

  assert.equal(creation.status, 'succeeded')
  assert.equal(backend.creations.charged(creation.id), 79)
})

test('what the two models cannot make is refused before anything is sent', () => {
  const { creations, registry, assets } = testBackend()
  registry.register(new WaveSpeedProvider({ apiKey: 'secret' }), WAVESPEED_MODELS)
  const photo = assets.save(picture('one'), 'upload').id

  assert.throws(() => creations.quote(KLING.id, videoParams({ aspectRatio: '3:4' })), /3:4 is only made from an image of that shape/)
  assert.equal(creations.quote(KLING.id, videoParams({ aspectRatio: '3:4', firstFrameAssetId: photo })).credits, 63)
  assert.throws(() => creations.quote(MAGI.id, videoParams({ resolution: '720p' })), /720p/)
  assert.equal(creations.quote(MAGI.id, videoParams({ resolution: '1080p', durationS: 5, audio: true })).credits, 40)
})

test('a reel on a model with one resolution is planned at that resolution', async () => {
  const backend = testBackend()
  backend.registry.register(new WaveSpeedProvider({ apiKey: 'secret' }), WAVESPEED_MODELS)
  const photos = ['one', 'two'].map((name) => backend.assets.save(picture(name), 'upload').id)
  const deps = { ...backend, assembler: new BytesAssembler() }

  const magi = await planReel(deps, { photos, videoModel: MAGI.id, aspectRatio: '3:4' })
  const kling = await planReel(deps, { photos, videoModel: KLING.id, aspectRatio: '3:4' })

  assert.equal(magi.resolution, '1080p')
  assert.equal(kling.resolution, '720p')
  // Two holds of 5 s and one travel of 6 s.
  assert.equal(magi.steps.reduce((sum, step) => sum + step.credits, 0), 40 + 48 + 40)
})
