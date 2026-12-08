import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { reviewShots } from '../src/agent/review.ts'
import { OpenRouterChat } from '../src/llm/openrouter.ts'
import type { ChatModel, ChatRequest, ChatResponse, ContentPart, Usage } from '../src/llm/types.ts'
import { NO_USAGE } from '../src/llm/types.ts'
import { apiKeyFromEnv, DEFAULT_CHAT_MODEL, DEFAULT_JUDGE_MODEL, openStudio } from '../src/studio.ts'
import type { Studio } from '../src/studio.ts'
import { errorMessage, StudioError } from '../src/util/errors.ts'
import { filmView } from '../src/views.ts'
import type { FilmView } from '../src/views.ts'
import { planFilm } from '../src/workflows/director.ts'
import { approveFilm, renderFilm } from '../src/workflows/film.ts'
import { FILM_CASES } from './cases.ts'
import type { FilmCase } from './cases.ts'
import { check, planChecks } from './checks.ts'
import type { Check } from './checks.ts'
import { judge } from './judge.ts'
import { FILM_RUBRIC, PLAN_RUBRIC } from './rubric.ts'
import type { Scored } from './rubric.ts'
import { SCENARIOS } from './scenarios.ts'
import type { Verdict } from './scenarios.ts'

// Three levels, cheapest first.
//
//   plan   a real planner writes each case's plan; free checks, then a judge on the text.   (cents)
//   agent  a real director model runs scripted conversations over the mock vendor;
//          checks read what it did from the trace.                                          (cents)
//   film   a real render of a case; the reviewer's verdicts and a judge on the frames.      (about $1 a case)
//
// Each run writes evals/results/<level>-<time>.json and adds a row to evals/scorecard.md.

export type Level = 'plan' | 'agent' | 'film'

export interface CaseResult {
  id: string
  about: string
  checks: Check[]
  /** Judge scores, 0 to 1. Absent when the level has no judge or the checks gated it. */
  judged?: Scored
  reasons?: Record<string, string>
  costUsd: number
  ms: number
  error?: string
}

export interface EvalRun {
  level: Level
  at: string
  commit: string
  chatModel: string
  judgeModel: string
  cases: CaseResult[]
  summary: { checksPassed: number; checksTotal: number; judged: number | null; costUsd: number; ms: number; failing: string[] }
}

export interface EvalOptions {
  /** Run only the case or scenario with this id. */
  only?: string
  chatModel?: string
  judgeModel?: string
  onProgress?: (line: string) => void
}

const HERE = fileURLToPath(new URL('.', import.meta.url))

/** A chat model that adds up what it costs, so a case can report its own spend. */
class Metered implements ChatModel {
  readonly id: string
  readonly usage: Usage = { ...NO_USAGE }
  private readonly inner: ChatModel
  /** Answers reviewer requests when set, instead of calling the model. */
  verdict: ((shot: number) => Verdict) | null = null

  constructor(inner: ChatModel) {
    this.inner = inner
    this.id = inner.id
  }

  async complete(request: ChatRequest): Promise<ChatResponse> {
    if (this.verdict && request.json?.name === 'verdict') {
      const text = request.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((part) => part.type === 'text')
      const shot = Number(/Storyboard entry for shot (\d+)/.exec(text?.type === 'text' ? text.text : '')?.[1] ?? 0)
      return { content: JSON.stringify(this.verdict(shot)), toolCalls: [], usage: NO_USAGE }
    }
    const response = await this.inner.complete(request)
    this.usage.inputTokens += response.usage.inputTokens
    this.usage.outputTokens += response.usage.outputTokens
    this.usage.costUsd += response.usage.costUsd
    return response
  }
}

function models(options: EvalOptions): { chat: () => Metered; judgeChat: Metered; chatModel: string; judgeModel: string } {
  const apiKey = apiKeyFromEnv()
  if (!apiKey) throw new StudioError('config', 'Evals call real models. Set OPENROUTER_API_KEY.')
  const chatModel = options.chatModel ?? process.env['STUDIO_CHAT_MODEL'] ?? DEFAULT_CHAT_MODEL
  const judgeModel = options.judgeModel ?? process.env['STUDIO_JUDGE_MODEL'] ?? DEFAULT_JUDGE_MODEL
  return {
    chat: () => new Metered(new OpenRouterChat({ apiKey, model: chatModel })),
    judgeChat: new Metered(new OpenRouterChat({ apiKey, model: judgeModel })),
    chatModel,
    judgeModel,
  }
}

/** A studio in a throwaway folder. `vendor` picks real or mock media; the chat model is always the one given. */
function freshStudio(chat: ChatModel, vendor: 'mock' | 'openrouter'): Studio {
  return openStudio({ home: mkdtempSync(join(tmpdir(), 'studio-eval-')), vendor, chat })
}

function planText(film: FilmView, kase: FilmCase): string {
  return [
    `Brief: ${kase.idea}${kase.requirements ? `\nRequirements: ${kase.requirements}` : ''}`,
    `Title: ${film.title}`,
    `Style: ${film.style}`,
    `Script:\n${film.script}`,
    `Characters:\n${film.characters.map((c) => `- ${c.name}: ${c.description}`).join('\n')}`,
    `Locations:\n${film.locations.map((l) => `- ${l.name}: ${l.description}`).join('\n')}`,
    `Shots:\n${film.shots.map((s) => `${s.shot}. [${s.durationS}s] ${s.location} | ${s.characters.join(', ')} | ${s.description} (camera: ${s.camera})`).join('\n')}`,
  ].join('\n\n')
}

async function timed(id: string, about: string, cost: () => number, work: () => Promise<Partial<CaseResult>>): Promise<CaseResult> {
  const started = Date.now()
  try {
    const result = await work()
    return { id, about, checks: [], ...result, costUsd: cost(), ms: Date.now() - started }
  } catch (err) {
    return { id, about, checks: [check('ran_without_error', false, errorMessage(err))], costUsd: cost(), ms: Date.now() - started, error: errorMessage(err) }
  }
}

// ---- the three levels ---------------------------------------------------------

async function planLevel(options: EvalOptions): Promise<EvalRun> {
  const m = models(options)
  const cases = FILM_CASES.filter((kase) => !options.only || kase.id === options.only)
  const results = await Promise.all(
    cases.map((kase) => {
      const chat = m.chat()
      const before = m.judgeChat.usage.costUsd
      return timed(kase.id, kase.source, () => chat.usage.costUsd + (m.judgeChat.usage.costUsd - before), async () => {
        const studio = freshStudio(chat, 'mock')
        const { film } = await planFilm(studio, { ...kase, imageModel: studio.defaults.imageModel, videoModel: studio.defaults.videoModel })
        const view = filmView(studio, film.project.id)
        const checks = planChecks(view, kase.limits)
        options.onProgress?.(`${kase.id}: planned ${view.shots.length} shots, ${checks.filter((c) => c.pass).length}/${checks.length} checks`)
        const judged = await judge(m.judgeChat, PLAN_RUBRIC, [{ type: 'text', text: planText(view, kase) }])
        return { checks, judged: judged.scored, reasons: judged.reasons }
      })
    }),
  )
  return finish('plan', m, results)
}

async function agentLevel(options: EvalOptions): Promise<EvalRun> {
  const m = models(options)
  const scenarios = SCENARIOS.filter((scenario) => !options.only || scenario.id === options.only)
  const results = await Promise.all(
    scenarios.map((scenario) => {
      const chat = m.chat()
      // Mock pictures cannot be looked at, so the reviewer is always scripted here: it passes every shot unless the scenario says otherwise.
      chat.verdict = () => ({ matches: true, issues: [], fix: '' })
      return timed(scenario.id, scenario.about, () => chat.usage.costUsd, async () => {
        const studio = freshStudio(chat, 'mock')
        const checks = await scenario.run({ studio, setVerdict: (verdict) => (chat.verdict = verdict) })
        options.onProgress?.(`${scenario.id}: ${checks.filter((c) => c.pass).length}/${checks.length} checks`)
        return { checks }
      })
    }),
  )
  return finish('agent', m, results)
}

async function filmLevel(options: EvalOptions): Promise<EvalRun> {
  const m = models(options)
  // Real renders cost money: without --case only the first case runs.
  const cases = FILM_CASES.filter((kase) => (options.only ? kase.id === options.only : kase === FILM_CASES[0]))
  const results: CaseResult[] = []
  for (const kase of cases) {
    const chat = m.chat()
    const before = m.judgeChat.usage.costUsd
    let mediaUsd = 0
    results.push(
      await timed(kase.id, kase.source, () => chat.usage.costUsd + (m.judgeChat.usage.costUsd - before) + mediaUsd, async () => {
        const studio = freshStudio(chat, 'openrouter')
        const { film } = await planFilm(studio, { ...kase, shots: kase.shots ?? 3, imageModel: studio.defaults.imageModel, videoModel: studio.defaults.videoModel })
        const id = film.project.id
        const quote = approveFilm(studio, id)
        options.onProgress?.(`${kase.id}: rendering ${filmView(studio, id).shots.length} shots for ${quote.credits} credits`)
        const report = await renderFilm(studio, id, { onEvent: (event) => event.type === 'step_finished' && options.onProgress?.(`  ${event.result.status} ${event.result.step.label}`) })
        mediaUsd = report.credits / 100
        const view = filmView(studio, id)
        const reviews = await reviewShots(studio, id)
        const passed = reviews.filter((review) => review.matches)

        const material: ContentPart[] = [{ type: 'text', text: planText(view, kase) }]
        for (const shot of view.shots.slice(0, 6)) {
          if (!shot.keyframeAssetId) continue
          material.push({ type: 'text', text: `Shot ${shot.shot} key picture:` }, { type: 'image', media: studio.assets.read(shot.keyframeAssetId) })
          if (shot.clipFile && studio.sampleFrames) {
            const frames = await studio.sampleFrames(shot.clipFile, shot.durationS)
            frames.forEach((media, i) => material.push({ type: 'text', text: `Shot ${shot.shot}, frame ${i + 1} of the clip:` }, { type: 'image', media }))
          }
        }
        const judged = await judge(m.judgeChat, FILM_RUBRIC, material)
        return {
          checks: [
            ...planChecks(view, kase.limits),
            check('render_completed', report.complete, report.results.filter((r) => r.status !== 'done').map((r) => `${r.step.label}: ${r.error}`).join('; ')),
            check('charged_what_was_quoted', report.credits <= quote.credits, `quoted ${quote.credits}, charged ${report.credits}`),
            check('all_shots_pass_review', passed.length === reviews.length, reviews.filter((r) => !r.matches).map((r) => `shot ${r.shot}: ${r.issues[0] ?? ''}`).join(' | ')),
          ],
          judged: judged.scored,
          reasons: { ...judged.reasons, final_cut: view.final ?? '', review_pass_rate: `${passed.length}/${reviews.length}` },
        }
      }),
    )
  }
  return finish('film', m, results)
}

// ---- results ------------------------------------------------------------------

function finish(level: Level, m: { chatModel: string; judgeModel: string }, cases: CaseResult[]): EvalRun {
  const checks = cases.flatMap((result) => result.checks.map((c) => ({ ...c, caseId: result.id })))
  const judged = cases.flatMap((result) => (result.judged ? [result.judged.overall] : []))
  const run: EvalRun = {
    level,
    at: new Date().toISOString(),
    commit: commit(),
    chatModel: m.chatModel,
    judgeModel: m.judgeModel,
    cases,
    summary: {
      checksPassed: checks.filter((c) => c.pass).length,
      checksTotal: checks.length,
      judged: judged.length > 0 ? Math.round((judged.reduce((a, b) => a + b, 0) / judged.length) * 1000) / 1000 : null,
      costUsd: Math.round(cases.reduce((sum, result) => sum + result.costUsd, 0) * 10000) / 10000,
      ms: cases.reduce((longest, result) => Math.max(longest, result.ms), 0),
      failing: checks.filter((c) => !c.pass).map((c) => `${c.caseId}/${c.name}`),
    },
  }
  record(run)
  return run
}

/** The commit the run was made at. A trailing "+" means there were uncommitted changes on top of it. */
function commit(): string {
  try {
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: HERE, encoding: 'utf8' }).trim()
    // Results and the scorecard are written by the runs themselves, so they do not count as changes.
    const dirty = git('status', '--porcelain', '--', '.', ':!evals/results', ':!evals/scorecard.md') !== ''
    return git('rev-parse', '--short', 'HEAD') + (dirty ? '+' : '')
  } catch {
    return 'unknown'
  }
}

const SCORECARD = join(HERE, 'scorecard.md')
const SCORECARD_HEAD =
  '# Scorecard\n\nOne row per eval run, newest last. `checks` are pass/fail facts read from the plan, the database and the trace. ' +
  '`judge` is the mean rubric score from 0 to 1 (see `rubric.ts`). Details of each run are in `results/`.\n\n' +
  '| when (UTC) | commit | level | model | checks | judge | cost | failing |\n|---|---|---|---|---|---|---|---|\n'

function record(run: EvalRun): void {
  const dir = join(HERE, 'results')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${run.level}-${run.at.replace(/[:.]/g, '-')}.json`), `${JSON.stringify(run, null, 2)}\n`)
  if (!existsSync(SCORECARD)) writeFileSync(SCORECARD, SCORECARD_HEAD)
  const s = run.summary
  appendFileSync(
    SCORECARD,
    `| ${run.at.slice(0, 16).replace('T', ' ')} | ${run.commit} | ${run.level} | ${run.chatModel} | ${s.checksPassed}/${s.checksTotal} | ${s.judged ?? '-'} | $${s.costUsd.toFixed(2)} | ${s.failing.join(', ') || '-'} |\n`,
  )
}

export function runEvals(level: Level, options: EvalOptions = {}): Promise<EvalRun> {
  if (level === 'plan') return planLevel(options)
  if (level === 'agent') return agentLevel(options)
  return filmLevel(options)
}

/** The run as text for the terminal: one block per case, failures spelled out. */
export function renderRun(run: EvalRun): string {
  const lines: string[] = []
  for (const result of run.cases) {
    const passed = result.checks.filter((c) => c.pass).length
    lines.push(`${result.id}  ${passed}/${result.checks.length} checks${result.judged ? `  judge ${result.judged.overall}` : ''}  $${result.costUsd.toFixed(3)}  ${(result.ms / 1000).toFixed(0)}s`)
    for (const c of result.checks.filter((c) => !c.pass)) lines.push(`    FAIL ${c.name}: ${c.detail}`)
    if (result.judged) {
      lines.push(`    ${Object.entries(result.judged.subMetrics).map(([name, score]) => `${name} ${score}`).join('  ')}`)
      for (const [id, score] of Object.entries(result.judged.checkpoints)) {
        if (score <= 0.5) lines.push(`    low  ${id} ${score}: ${result.reasons?.[id] ?? ''}`)
      }
    }
  }
  const s = run.summary
  lines.push('', `${run.level}: ${s.checksPassed}/${s.checksTotal} checks${s.judged === null ? '' : `, judge ${s.judged}`}, $${s.costUsd.toFixed(2)}, with ${run.chatModel} at ${run.commit}`)
  return lines.join('\n')
}
