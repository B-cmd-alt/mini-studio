import { createReadStream, statSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { approve, chatState, decline, sendMessage, startChat } from '../agent/session.ts'
import type { TurnHooks, TurnResult } from '../agent/session.ts'
import type { Id } from '../domain/types.ts'
import { renderTrace, summarizeTrace } from '../obs/trace.ts'
import type { Studio } from '../studio.ts'
import { errorMessage, StudioError } from '../util/errors.ts'
import { filmView } from '../views.ts'

// The HTTP API the web app talks to. Plain JSON, except the three calls that
// run an agent turn: those answer with a stream of server-sent events, so the
// page can show each tool call and render step as it happens.
//
//   GET  /api/account
//   GET  /api/projects
//   GET  /api/films/:id
//   GET  /api/assets/:id                 the file itself, with Range support for video
//   GET  /api/chats
//   POST /api/chats                      { projectId?, mode?, autoApproveCredits? }
//   GET  /api/chats/:run
//   POST /api/chats/:run/messages        { text }   -> event stream
//   POST /api/chats/:run/approve                    -> event stream
//   POST /api/chats/:run/decline         { note? }  -> event stream
//   GET  /api/chats/:run/trace

export interface ApiOptions {
  port: number
  host?: string
  /** The origins allowed to call this API from a browser. Default: the web app on port 3000. */
  webOrigins?: string[]
}

const STATUS: Partial<Record<StudioError['code'], number>> = {
  not_found: 404,
  invalid_params: 400,
  unknown_model: 400,
  insufficient_credits: 402,
  over_budget: 402,
  not_approved: 409,
}

export function serveApi(studio: Studio, options: ApiOptions): Promise<Server> {
  const allowed = options.webOrigins ?? ['http://localhost:3000', 'http://127.0.0.1:3000']

  const server = createServer((req, res) => {
    // Only the web app's origin may call from a browser. This API can spend
    // credits, so a page on some other site must not be able to reach it.
    const origin = req.headers.origin
    res.setHeader('Access-Control-Allow-Origin', origin && allowed.includes(origin) ? origin : (allowed[0] ?? 'null'))
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Vary', 'Origin')
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end()
      return
    }
    route(studio, req, res).catch((err) => {
      if (res.headersSent) return res.end()
      const status = err instanceof StudioError ? (STATUS[err.code] ?? 500) : 500
      json(res, status, { error: { code: err instanceof StudioError ? err.code : 'internal', message: errorMessage(err) } })
    })
  })
  return new Promise((resolve) => server.listen(options.port, options.host ?? '127.0.0.1', () => resolve(server)))
}

async function route(studio: Studio, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const parts = url.pathname.split('/').filter(Boolean)
  const key = `${req.method} /${parts.map((part, i) => (i === 2 && parts.length >= 3 ? ':id' : part)).join('/')}`
  const id = parts[2] ?? ''

  switch (key) {
    case 'GET /api/account':
      return json(res, 200, {
        balance: studio.credits.balance(),
        vendor: studio.vendor,
        planner: studio.chat.id,
        models: studio.defaults,
      })

    case 'GET /api/projects':
      return json(
        res,
        200,
        studio.store.listProjects().map((project) => ({
          id: project.id,
          title: project.title,
          shots: studio.store.listShots(project.id).length,
          spentCredits: studio.store.projectSpend(project.id),
          hasFinal: project.finalAssetId !== null,
        })),
      )

    case 'GET /api/films/:id':
      return json(res, 200, filmView(studio, id))

    case 'GET /api/assets/:id':
      return sendAsset(studio, id, req, res)

    case 'GET /api/chats':
      return json(res, 200, studio.store.listRuns({ limit: 20 }).filter((run) => run.kind === 'chat'))

    case 'POST /api/chats': {
      const body = (await readJson(req)) as { projectId?: Id; mode?: 'guide' | 'auto'; autoApproveCredits?: number }
      const run = startChat(studio, body)
      return json(res, 201, chatView(studio, run.id))
    }

    case 'GET /api/chats/:id':
      return json(res, 200, chatView(studio, id))

    case 'GET /api/chats/:id/trace':
      studio.store.getRun(id)
      return json(res, 200, {
        summary: summarizeTrace(studio.store, id),
        text: renderTrace(studio.store, id),
        events: studio.store.listEvents(id),
      })

    case 'POST /api/chats/:id/messages': {
      const body = (await readJson(req)) as { text?: string }
      if (!body.text?.trim()) throw new StudioError('invalid_params', 'A message needs text')
      const text = body.text
      chatState(studio, id)
      return stream(res, (hooks) => sendMessage(studio, id, text, hooks))
    }

    case 'POST /api/chats/:id/approve':
      chatState(studio, id)
      return stream(res, (hooks) => approve(studio, id, hooks))

    case 'POST /api/chats/:id/decline': {
      const body = (await readJson(req)) as { note?: string }
      chatState(studio, id)
      return stream(res, (hooks) => decline(studio, id, body.note ?? '', hooks))
    }

    default:
      throw new StudioError('not_found', `No route for ${req.method} ${url.pathname}`)
  }
}

export interface ChatLine {
  role: 'user' | 'assistant' | 'note'
  text: string
}

/** What the page shows of a chat: the words exchanged, not the tool traffic. */
export function chatView(studio: Studio, runId: Id) {
  const run = studio.store.getRun(runId)
  const state = chatState(studio, runId)
  const messages = state.messages.flatMap((message): ChatLine[] => {
    if (typeof message.content !== 'string' || message.content.trim() === '') return []
    if (message.role === 'assistant') return [{ role: 'assistant', text: message.content }]
    if (message.role !== 'user') return []
    // Lines the studio wrote on the user's behalf (approved, declined) are shown as notes.
    const note = /^\[(.*?)\](.*)$/s.exec(message.content)
    if (!note) return [{ role: 'user', text: message.content }]
    const text = `${note[1]}${note[2]}`.replace('The user approved the quote of', 'You approved').replace('The user declined', 'You declined')
    return [{ role: 'note', text: text.trim() }]
  })
  return { runId, status: run.status, projectId: state.projectId, mode: state.mode, pending: state.pending, messages }
}

/**
 * Runs an agent turn and sends what happens as server-sent events:
 * `span` for each tool call and sub-agent, `render` for each render step,
 * then one `done` with the result, or one `error`.
 */
async function stream(res: ServerResponse, turn: (hooks: TurnHooks) => Promise<TurnResult>): Promise<void> {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  const send = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  try {
    const result = await turn({
      onSpan: (notice) => {
        if (notice.type === 'tool' || notice.type === 'agent') send('span', notice)
      },
      onRender: (event) => send('render', event),
    })
    send('done', result)
  } catch (err) {
    send('error', { code: err instanceof StudioError ? err.code : 'internal', message: errorMessage(err) })
  }
  res.end()
}

function sendAsset(studio: Studio, assetId: Id, req: IncomingMessage, res: ServerResponse): void {
  const asset = studio.store.getAsset(assetId)
  const path = studio.assets.pathOf(asset)
  const size = statSync(path).size
  const headers = { 'Content-Type': asset.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable' }
  // Browsers ask for video in byte ranges; without this seeking does not work.
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  if (range) {
    const start = range[1] ? Number(range[1]) : 0
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
    if (start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end()
      return
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 })
    createReadStream(path, { start, end }).pipe(res)
    return
  }
  res.writeHead(200, { ...headers, 'Content-Length': size })
  createReadStream(path).pipe(res)
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new StudioError('invalid_params', 'The request body is not valid JSON')
  }
}
