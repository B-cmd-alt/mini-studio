import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcpServer, serveHttp } from '../src/mcp/server.ts'
import { PLAN_REPLIES, SCRIPT, SHOTS, testStudio } from './helpers.ts'

// The MCP server driven by a real MCP client: in memory, over HTTP, and as a child process on stdio.

interface ToolReply {
  isError: boolean
  json: any
  images: number
}

async function connect(options: Parameters<typeof testStudio>[0] = {}) {
  const backend = testStudio(options)
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await createMcpServer(backend.studio).connect(serverSide)
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(clientSide)
  return { ...backend, client, call: caller(client) }
}

function caller(client: Client) {
  return async (name: string, args: Record<string, unknown> = {}): Promise<ToolReply> => {
    const result = await client.callTool({ name, arguments: args })
    const content = result.content as { type: string; text?: string }[]
    return {
      isError: result.isError === true,
      json: JSON.parse(content.find((part) => part.type === 'text')?.text ?? 'null'),
      images: content.filter((part) => part.type === 'image').length,
    }
  }
}

test('the server lists its tools with schemas and marks which ones only read', async () => {
  const { client } = await connect()

  const { tools } = await client.listTools()
  const byName = new Map(tools.map((tool) => [tool.name, tool]))

  for (const name of ['get_account', 'list_models', 'get_model_cost', 'generate_image', 'generate_video', 'wait_creation', 'upload_file', 'plan_shots', 'get_film', 'update_shot', 'quote_film', 'render_film', 'review_film']) {
    assert.ok(byName.has(name), `missing tool ${name}`)
  }
  assert.equal(byName.get('quote_film')?.annotations?.readOnlyHint, true)
  assert.equal(byName.get('render_film')?.annotations?.readOnlyHint, false)
  assert.deepEqual(byName.get('update_shot')?.inputSchema.required, ['project_id', 'shot'])
  assert.match(client.getInstructions() ?? '', /never set max_credits to a number they have not seen/)
})

test('a single generation runs through MCP and is charged', async () => {
  const { call } = await connect()

  assert.equal((await call('get_model_cost', { model: 'mock/video', duration_s: 8 })).json.credits, 24)
  const image = await call('generate_image', { prompt: 'a tortoise', model: 'mock/image' })
  assert.equal(image.json.status, 'succeeded')
  assert.equal(image.json.credits, 2)

  const clip = await call('generate_video', { prompt: 'it walks', model: 'mock/video', first_frame_asset_id: image.json.assetId, wait_seconds: 0 })
  assert.equal(clip.json.status, 'running')
  assert.match(clip.json.note, /wait_creation/)
  assert.equal((await call('wait_creation', { id: clip.json.id })).json.status, 'succeeded')
  assert.equal((await call('get_account')).json.balance, 1000 - 2 - 12)
})

test('a failing call comes back as an error the calling model can read, not a protocol failure', async () => {
  const { call } = await connect()

  const bad = await call('generate_video', { prompt: 'x', model: 'mock/video', duration_s: 5 })

  assert.equal(bad.isError, true)
  assert.equal(bad.json.error.code, 'invalid_params')
  assert.match(bad.json.error.message, /duration 5s is not supported \(use 4, 6, 8\)/)
  assert.equal((await call('get_film', { project_id: 'prj_nope' })).json.error.code, 'not_found')
})

test('a film is planned for free, rendered only with the amount the user agreed to, and re-rendered shot by shot', async () => {
  const { call, mock } = await connect({ replies: [...PLAN_REPLIES] })

  const plan = await call('plan_shots', { idea: 'The tortoise and the hare', shots: 3 })
  const id = plan.json.id as string
  assert.equal(plan.json.shots.length, 3)
  assert.equal(plan.json.creditsToUpdate, 56)
  assert.equal(mock.submitted.length, 0)

  const unasked = await call('render_film', { project_id: id })
  assert.equal(unasked.json.error.code, 'not_approved')
  assert.match(unasked.json.error.message, /Rendering costs 56 credits\. Show that to the user\..*max_credits: 56/)
  assert.equal((await call('render_film', { project_id: id, max_credits: 40 })).json.error.code, 'not_approved')
  assert.equal(mock.submitted.length, 0)

  const rendered = await call('render_film', { project_id: id, max_credits: 56 })
  assert.equal(rendered.json.status, 'complete')
  assert.equal(rendered.json.credits_charged, 56)
  assert.equal((await call('render_film', { project_id: id })).json.status, 'up_to_date')

  const edit = await call('update_shot', { project_id: id, shot: 2, description: 'The hare snores under a tree.' })
  assert.deepEqual(edit.json.now_stale, ['Shot 2 key picture', 'Shot 2 clip (6s)'])
  assert.equal(edit.json.credits_to_update, 20)
  assert.equal((await call('render_film', { project_id: id })).json.error.code, 'not_approved', 'the earlier agreement does not cover new spending')
  assert.equal((await call('render_film', { project_id: id, max_credits: 20 })).json.credits_charged, 20)

  const film = await call('get_film', { project_id: id })
  assert.equal(film.json.finalUpToDate, true)
  assert.equal(film.json.spentCredits, 76)
})

test('a render that outlasts the call keeps going, and calling again waits on the same render', async () => {
  const { call, mock } = await connect({ replies: [...PLAN_REPLIES] })
  const id = (await call('plan_shots', { idea: 'The tortoise and the hare' })).json.id as string
  // The test vendor answers instantly; slow it down so the render is still going when the first call returns.
  const poll = mock.poll.bind(mock)
  mock.poll = async (jobId) => {
    await new Promise((resolve) => setTimeout(resolve, 15))
    return poll(jobId)
  }

  const started = await call('render_film', { project_id: id, max_credits: 56, wait_seconds: 0 })
  assert.equal(started.json.status, 'rendering')
  assert.equal((await call('get_film', { project_id: id })).json.rendering, true)

  const finished = await call('render_film', { project_id: id })
  assert.equal(finished.json.status, 'complete')
  assert.equal(mock.submitted.length, 10, 'the second call did not start a second render')
})

test('an image result carries the picture itself, so the calling model can look at it', async () => {
  const { call, assets } = await connect()
  const png = assets.save({ bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'), mime: 'image/png' }, 'upload')

  const viewed = await call('view_asset', { asset_id: png.id })

  assert.equal(viewed.json.kind, 'image')
  assert.equal(viewed.images, 1)
})

test('the same server answers over HTTP, and refuses a request without the token', async () => {
  const { studio } = testStudio()
  const http = await serveHttp(studio, { port: 0, token: 'secret' })
  const url = new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`)
  try {
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer secret' } } }))
    assert.equal((await caller(client)('get_account')).json.balance, 1000)
    assert.ok((await client.listTools()).tools.length >= 20)
    await client.close()

    const refused = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(refused.status, 401)
  } finally {
    http.close()
  }
})

test('the CLI serves MCP on stdio to a client that starts it as a child process', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', 'src/cli/main.ts', 'mcp'],
    env: { ...(process.env as Record<string, string>), STUDIO_HOME: mkdtempSync(join(tmpdir(), 'studio-mcp-')), STUDIO_VENDOR: 'mock' },
    stderr: 'ignore',
  })
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(transport)
  try {
    assert.equal(client.getServerVersion()?.name, 'mini-studio')
    const models = await caller(client)('list_models', { kind: 'video' })
    assert.ok((models.json as { id: string }[]).some((model) => model.id === 'mock/video'))
  } finally {
    await client.close()
  }
})
