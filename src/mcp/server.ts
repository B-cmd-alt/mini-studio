import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { Pause } from '../agent/tools.ts'
import type { Tool } from '../agent/tools.ts'
import type { Studio } from '../studio.ts'
import { errorMessage, StudioError } from '../util/errors.ts'
import { studioTools, WithImages } from './tools.ts'

export const SERVER_INFO = { name: 'mini-studio', version: '0.1.0' }

const INSTRUCTIONS =
  'A small video studio. To make a film: plan_shots (free) returns a plan and its cost; show both to the user; ' +
  'change the plan with the update tools; when the user agrees to the cost call render_film with max_credits set ' +
  'to that cost; then review_film. Generating costs credits and the user decides what is spent: never set ' +
  'max_credits to a number they have not seen. Editing a shot makes only that shot stale, so a second render is cheap.'

/** An MCP server over the studio. One per connection; they all share the same Studio. */
export function createMcpServer(studio: Studio, tools: Tool<any>[] = studioTools(studio)): McpServer {
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS })
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.schema,
        // Hints for the client: which calls are safe to make without asking the user.
        annotations: { readOnlyHint: tool.effect === 'read', destructiveHint: false, openWorldHint: tool.effect === 'spend' },
      },
      async (args: unknown) => callTool(tool, args),
    )
  }
  return server
}

/** Runs a tool and shapes the result for MCP. A failure is a result with isError, so the calling model can read why. */
async function callTool(tool: Tool<any>, args: unknown): Promise<CallToolResult> {
  try {
    let value: unknown = await tool.run(args)
    if (value instanceof Pause) value = value.content
    const images = value instanceof WithImages ? value.images : []
    if (value instanceof WithImages) value = value.value
    return {
      content: [
        { type: 'text', text: JSON.stringify(value ?? { ok: true }, null, 2) },
        ...images.map((media) => ({
          type: 'image' as const,
          data: Buffer.from(media.bytes).toString('base64'),
          mimeType: media.mime,
        })),
      ],
    }
  } catch (err) {
    const code = err instanceof StudioError ? err.code : 'internal'
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code, message: errorMessage(err) } }) }] }
  }
}

/** Serves MCP on stdin/stdout, for a client that starts the studio as a child process. Resolves when the client disconnects. */
export async function serveStdio(studio: Studio): Promise<void> {
  const server = createMcpServer(studio)
  const transport = new StdioServerTransport()
  const closed = new Promise<void>((resolve) => {
    transport.onclose = () => resolve()
  })
  await server.connect(transport)
  await closed
}

export interface HttpOptions {
  port: number
  host?: string
  /** When set, requests must carry "Authorization: Bearer <token>". */
  token?: string
}

/**
 * Serves MCP over HTTP at /mcp. Stateless: every request gets its own server
 * and transport, so there is no session to lose and any number of instances
 * can sit behind a load balancer. The state is in the database.
 */
export function serveHttp(studio: Studio, options: HttpOptions): Promise<Server> {
  // One tool set for the whole process, so a render started by one request is seen by the next.
  const tools = studioTools(studio)

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname === '/health') return send(res, 200, { ok: true })
    if (url.pathname !== '/mcp') return send(res, 404, { error: 'Not found. The MCP endpoint is /mcp.' })
    if (options.token && req.headers.authorization !== `Bearer ${options.token}`) {
      res.setHeader('WWW-Authenticate', 'Bearer')
      return send(res, 401, { error: 'invalid_token' })
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'This server is stateless: use POST.' })

    const server = createMcpServer(studio, tools)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req, res, await readJson(req))
  }

  const http = createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) send(res, 500, { error: errorMessage(err) })
    })
  })
  return new Promise((resolve) => http.listen(options.port, options.host ?? '127.0.0.1', () => resolve(http)))
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : undefined
}
