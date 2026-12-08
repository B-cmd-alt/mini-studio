import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { serveApi } from '../src/api/server.ts'
import { OfflineChat } from '../src/llm/offline.ts'
import { testStudio } from './helpers.ts'

// The HTTP API end to end, over a real socket, with the offline director and the mock vendor.

const backend = testStudio()
backend.studio.chat = new OfflineChat()
let base = ''
let close: () => void = () => {}

before(async () => {
  const server = await serveApi(backend.studio, { port: 0 })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  close = () => server.close()
})
after(() => close())

const get = async (path: string): Promise<any> => (await fetch(base + path)).json()
const post = async (path: string, body: unknown = {}): Promise<any> =>
  (await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json()

/** Posts and reads the reply as a list of server-sent events. */
async function events(path: string, body: unknown = {}): Promise<{ event: string; data: any }[]> {
  const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal(res.headers.get('content-type'), 'text/event-stream')
  return (await res.text())
    .split('\n\n')
    .filter(Boolean)
    .map((block) => ({
      event: /^event: (.*)$/m.exec(block)?.[1] ?? '',
      data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? 'null'),
    }))
}

test('a film is made through the API: chat, plan, quote, approve, render, watch', async () => {
  const chat = await post('/api/chats')
  assert.equal(chat.messages.length, 0)

  const planned = await events(`/api/chats/${chat.runId}/messages`, { text: 'A cat and a dog meet a new cat' })
  assert.deepEqual(planned.filter((e) => e.event === 'span' && e.data.phase === 'start').map((e) => e.data.name), ['plan_shots', 'scriptwriter', 'storyboard artist', 'storyboard editor'])
  const done = planned.at(-1)
  assert.equal(done?.event, 'done')
  assert.equal(done?.data.stop, 'answered')

  const film = await get(`/api/films/${done?.data.projectId}`)
  assert.equal(film.shots.length, 3)
  assert.equal(film.creditsToUpdate, 48)
  assert.deepEqual(film.shots.map((s: any) => s.keyframe), ['missing', 'missing', 'missing'])

  const asked = (await events(`/api/chats/${chat.runId}/messages`, { text: 'make it' })).at(-1)
  assert.equal(asked?.data.stop, 'paused')
  assert.equal(asked?.data.pending.credits, 48)
  assert.equal((await get('/api/account')).balance, 1000)

  const rendered = await events(`/api/chats/${chat.runId}/approve`)
  assert.equal(rendered.filter((e) => e.event === 'render' && e.data.type === 'step_finished').length, 9)
  assert.equal(rendered.at(-1)?.data.stop, 'answered')
  assert.equal((await get('/api/account')).balance, 952)

  const after = await get(`/api/films/${done?.data.projectId}`)
  assert.equal(after.finalUpToDate, true)
  assert.deepEqual(after.shots.map((s: any) => s.clip), ['ready', 'ready', 'ready'])

  const view = await get(`/api/chats/${chat.runId}`)
  assert.deepEqual(view.messages.map((m: any) => m.role), ['user', 'assistant', 'user', 'note', 'assistant'])
  assert.equal(view.messages[3].text, 'You approved 48 credits.')
  assert.equal(view.status, 'done')

  const trace = await get(`/api/chats/${chat.runId}/trace`)
  assert.equal(trace.summary.errors, 0)
  assert.match(trace.text, /tool\s+render_film/)

  // The pictures and the final cut are served as files, and video in byte ranges.
  const picture = await fetch(`${base}/api/assets/${after.shots[0].keyframeAssetId}`)
  assert.equal(picture.headers.get('content-type'), 'image/svg+xml')
  const part = await fetch(`${base}/api/assets/${after.finalAssetId}`, { headers: { Range: 'bytes=0-9' } })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-type'), 'video/mp4')
  assert.equal((await part.arrayBuffer()).byteLength, 10)
})

test('errors are JSON with a status that says what kind, and only the web origin is allowed', async () => {
  const missing = await fetch(`${base}/api/films/prj_nope`)
  assert.equal(missing.status, 404)
  assert.equal(((await missing.json()) as any).error.code, 'not_found')

  const badBody = await fetch(`${base}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' })
  assert.equal(badBody.status, 400)

  const chat = await post('/api/chats')
  const empty = await fetch(`${base}/api/chats/${chat.runId}/messages`, { method: 'POST', body: '{"text": " "}' })
  assert.equal(empty.status, 400)
  const nothingToApprove = await events(`/api/chats/${chat.runId}/approve`)
  assert.deepEqual(nothingToApprove.map((e) => e.event), ['error'])
  assert.equal(nothingToApprove[0]?.data.code, 'not_found')

  assert.equal((await fetch(`${base}/api/nope`)).status, 404)
  const preflight = await fetch(`${base}/api/chats`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:3000')
  const ours = await fetch(`${base}/api/account`, { headers: { Origin: 'http://127.0.0.1:3000' } })
  assert.equal(ours.headers.get('access-control-allow-origin'), 'http://127.0.0.1:3000')
})
