import type { Id, ProjectMode, Run } from '../domain/types.ts'
import type { Usage } from '../llm/types.ts'
import { RunTracer } from '../obs/trace.ts'
import type { SpanNotice } from '../obs/trace.ts'
import type { Studio } from '../studio.ts'
import { StudioError } from '../util/errors.ts'
import { newId } from '../util/ids.ts'
import { approveFilm } from '../workflows/film.ts'
import type { RenderEvent } from '../workflows/film.ts'
import { compact } from './context.ts'
import { directorTools } from './director.ts'
import { runAgent } from './loop.ts'
import type { StopReason } from './loop.ts'
import { directorSystem } from './prompt.ts'
import { loadSkills } from '../skills.ts'
import { skillTools } from './skill-tools.ts'
import type { PendingApproval, SessionState } from './state.ts'
import { Toolbox } from './tools.ts'

// A chat is a run row plus its saved state. Every function here takes a run id
// and loads the state from the database, so the next message can come from a
// different process: a new CLI call, another web request, or a restart after a crash.

export interface ChatOptions {
  /** Open the chat on an existing film instead of starting a new one. */
  projectId?: Id
  mode?: ProjectMode
  /** Auto mode only: total spend on the film that needs no question. */
  autoApproveCredits?: number
}

export interface TurnHooks {
  /** Every model call, tool call and sub-agent as it starts and ends. */
  onSpan?: (notice: SpanNotice) => void
  onRender?: (event: RenderEvent) => void
}

export interface TurnResult {
  runId: Id
  reply: string
  stop: StopReason
  /** Set when the turn ended on a quote the user has to answer. */
  pending: PendingApproval | null
  projectId: Id | null
  steps: number
  usage: Usage
}

export function startChat(studio: Studio, options: ChatOptions = {}): Run {
  if (options.projectId) studio.store.getProject(options.projectId)
  const at = new Date().toISOString()
  const run: Run = {
    id: newId('run'),
    projectId: options.projectId ?? null,
    kind: 'chat',
    status: 'done',
    createdAt: at,
    updatedAt: at,
  }
  const state: SessionState = {
    messages: [],
    projectId: options.projectId ?? null,
    mode: options.mode ?? 'guide',
    autoApproveCredits: options.autoApproveCredits ?? 0,
    pending: null,
  }
  studio.store.tx(() => {
    studio.store.insertRun(run)
    studio.store.setRunState(run.id, state)
  })
  return run
}

export function chatState(studio: Studio, runId: Id): SessionState {
  const state = studio.store.getRunState(runId) as SessionState | null
  if (!state) throw new StudioError('not_found', `Run ${runId} is not a chat`)
  return state
}

export async function sendMessage(studio: Studio, runId: Id, text: string, hooks: TurnHooks = {}): Promise<TurnResult> {
  const state = chatState(studio, runId)
  // Saying something else instead of answering the quote withdraws the quote.
  state.pending = null
  state.messages.push({ role: 'user', content: text })
  return turn(studio, runId, state, hooks)
}

/**
 * The user said yes to the quote on the table. This is the only path that
 * raises a film's budget from a chat, and no tool can reach it.
 */
export async function approve(studio: Studio, runId: Id, hooks: TurnHooks = {}): Promise<TurnResult> {
  const state = chatState(studio, runId)
  if (!state.pending || !state.projectId) throw new StudioError('not_found', 'There is no quote waiting for an answer')
  const quote = approveFilm(studio, state.projectId)
  state.pending = null
  state.messages.push({ role: 'user', content: `[The user approved the quote of ${quote.credits} credits.]` })
  return turn(studio, runId, state, hooks)
}

export async function decline(studio: Studio, runId: Id, note = '', hooks: TurnHooks = {}): Promise<TurnResult> {
  const state = chatState(studio, runId)
  if (!state.pending) throw new StudioError('not_found', 'There is no quote waiting for an answer')
  state.pending = null
  state.messages.push({ role: 'user', content: `[The user declined the quote.]${note ? ` ${note}` : ''}` })
  return turn(studio, runId, state, hooks)
}

async function turn(studio: Studio, runId: Id, state: SessionState, hooks: TurnHooks): Promise<TurnResult> {
  const { store } = studio
  const tracer = new RunTracer(store, runId, hooks.onSpan)
  const save = (): void => {
    store.setRunState(runId, state)
    if (state.projectId) store.updateRun(runId, { projectId: state.projectId })
  }
  store.updateRun(runId, { status: 'running' })
  save()

  try {
    const skills = loadSkills()
    const result = await tracer.span(
      'step',
      'turn',
      state.messages.at(-1)?.content,
      () =>
        runAgent({
          chat: studio.chat,
          toolbox: new Toolbox([
            ...directorTools({ studio, session: state, tracer, onRender: hooks.onRender }),
            ...skillTools(skills),
          ]),
          system: () => directorSystem(studio, state, skills),
          messages: state.messages,
          view: compact,
          // A whole film in auto mode is plan, approval, render, review, a repair round and a report.
          maxSteps: 20,
          tracer,
          // Saved after every step, so a crash loses at most the step in flight.
          onStep: save,
        }),
      // Tokens and cost are on the model-call spans underneath; repeating them here would count them twice.
      (value) => ({ output: { reply: value.reply, stop: value.stop, steps: value.steps } }),
    )
    save()
    store.updateRun(runId, { status: result.stop === 'paused' ? 'waiting' : 'done' })
    return {
      runId,
      reply: result.reply || fallbackReply(result.stop, state),
      stop: result.stop,
      pending: state.pending,
      projectId: state.projectId,
      steps: result.steps,
      usage: result.usage,
    }
  } catch (err) {
    store.updateRun(runId, { status: 'failed' })
    throw err
  }
}

/** Something to show when the model stopped without writing anything itself. */
function fallbackReply(stop: StopReason, state: SessionState): string {
  if (stop === 'paused' && state.pending) {
    return `This will cost ${state.pending.credits} credits for ${state.pending.steps.length} steps. Approve?`
  }
  if (stop === 'max_steps') return 'I stopped before finishing because this turn took too many steps. Say "continue" to carry on.'
  return 'Done.'
}
