import { StudioError } from '../util/errors.ts'
import type { ChatModel, ChatRequest, ChatResponse } from './types.ts'
import { NO_USAGE } from './types.ts'

/**
 * A planner that needs no network and no key. It writes a fixed three-beat
 * story around the idea, so every command can be tried for free. It is a
 * stand-in, not a writer: set OPENROUTER_API_KEY for a real model.
 */
export class OfflineChat implements ChatModel {
  readonly id = 'offline'

  private calls = 0

  async complete(request: ChatRequest): Promise<ChatResponse> {
    const prompt = lastUserText(request)
    if (request.json?.name === 'script') return reply(scriptFor(prompt))
    if (request.json?.name === 'storyboard') return reply(storyboardFor(request, prompt))
    // The offline editor changes nothing: it hands the shots back as they came.
    if (request.json?.name === 'storyboard_edit') return reply({ shots: JSON.parse(prompt) })
    // The offline reviewer cannot look at pictures, so it passes everything.
    if (request.json?.name === 'verdict') return reply({ matches: true, issues: [], fix: '' })
    if (request.tools) return this.direct(request)
    throw new StudioError('config', 'The offline model cannot answer this. Set OPENROUTER_API_KEY to use a real model.')
  }

  /**
   * A director by rules, so the chat and the web app can be tried without a
   * key: an idea is planned, "make it" asks for approval, an approval renders
   * and reviews, and "shot 2: ..." rewrites a shot.
   */
  private direct(request: ChatRequest): ChatResponse {
    const call = (name: string, args: unknown = {}): ChatResponse => ({
      content: '',
      toolCalls: [{ id: `offline_${++this.calls}`, name, arguments: JSON.stringify(args) }],
      usage: NO_USAGE,
    })
    const say = (content: string): ChatResponse => ({ content, toolCalls: [], usage: NO_USAGE })
    const last = request.messages.at(-1)

    if (last?.role === 'tool') {
      const asked = request.messages.findLast((m) => m.role === 'assistant')
      const tool = asked?.role === 'assistant' ? asked.toolCalls?.find((c) => c.id === last.toolCallId)?.name : undefined
      const result = JSON.parse(last.content) as { error?: { message: string }; status?: string; credits_charged?: number }
      if (result.error) return say(`That did not work: ${result.error.message}`)
      if (tool === 'plan_shots') return say('I planned the film. This is the offline planner, so the story is a fixed three beats around your idea. Tell me a change such as "shot 2: the hero waves", or say "make it" to render.')
      if (tool === 'request_approval') return result.status === 'approved' ? call('render_film') : say('Everything is already rendered.')
      if (tool === 'render_film') return call('review_film')
      if (tool === 'review_film') return say('The film is rendered. The offline reviewer does not look at pictures, so nothing was checked.')
      return say('Changed. Say "make it" to render what is now out of date.')
    }

    const text = last?.role === 'user' && typeof last.content === 'string' ? last.content : ''
    const system = request.messages[0]?.role === 'system' ? request.messages[0].content : ''
    if (text.startsWith('[The user approved')) return call('render_film')
    if (text.startsWith('[The user declined')) return say('Understood. Nothing was rendered.')
    if (system.includes('No film yet.')) return call('plan_shots', { idea: text })
    const edit = /shot\s+(\d+)\s*[:,-]?\s*(.+)/i.exec(text)
    if (edit) return call('update_shot', { shot: Number(edit[1]), description: (edit[2] as string).trim() })
    if (/\b(make it|render|go ahead|go|yes|looks good)\b/i.test(text)) return call('request_approval')
    return say('I am the offline stand-in for the director. I can plan a film from an idea, change a shot ("shot 2: ..."), and render ("make it"). Set OPENROUTER_API_KEY for the real one.')
  }
}

function reply(value: unknown): ChatResponse {
  return { content: JSON.stringify(value), toolCalls: [], usage: NO_USAGE }
}

function lastUserText(request: ChatRequest): string {
  const message = request.messages.findLast((m) => m.role === 'user')
  return message && typeof message.content === 'string' ? message.content : ''
}

function scriptFor(prompt: string): unknown {
  const idea = /^Idea: (.*)$/m.exec(prompt)?.[1]?.trim() || 'An untitled story'
  const style = /^Visual style \(use this\): (.*)$/m.exec(prompt)?.[1]?.trim()
  return {
    title: idea.split(/\s+/).slice(0, 6).join(' ').replace(/[.?!,]+$/, ''),
    style: style || 'Flat color storybook illustration',
    script: `We meet the hero of the story: ${idea}\nSomething goes wrong and the hero has to act.\nThe hero finds a way and the day ends well.`,
    characters: [{ name: 'Hero', description: 'the main character, drawn with a round friendly face and a yellow coat' }],
    locations: [
      { name: 'Home', description: 'a small cozy room in warm morning light' },
      { name: 'Outside', description: 'a wide green hill under a clear sky' },
    ],
  }
}

function storyboardFor(request: ChatRequest, prompt: string): unknown {
  // The schema lists the names and clip lengths this film allows; read them from there.
  const item = (request.json?.schema as SchemaNode | undefined)?.properties?.['shots']?.items?.properties ?? {}
  const locations = (item['location']?.enum ?? ['Home']) as string[]
  const characters = (item['characters']?.items?.enum ?? ['Hero']) as string[]
  const duration = ((item['durationS']?.enum ?? [4]) as number[])[0] ?? 4
  const beats = (/Script:\n([\s\S]*?)\n\n/.exec(prompt)?.[1] ?? 'The story begins.\nThe story ends.').split('\n')
  const count = Math.max(1, Number(/Aim for (\d+) shots/.exec(prompt)?.[1] ?? beats.length))
  return {
    shots: Array.from({ length: count }, (_, i) => ({
      location: locations[Math.min(Math.floor((i * locations.length) / count), locations.length - 1)],
      characters: characters.slice(0, 1),
      description: beats[Math.min(Math.floor((i * beats.length) / count), beats.length - 1)],
      camera: i === 0 ? 'wide shot' : 'medium shot',
      dialogue: '',
      durationS: duration,
    })),
  }
}

interface SchemaNode {
  properties?: Record<string, SchemaNode>
  items?: SchemaNode
  enum?: unknown[]
}
