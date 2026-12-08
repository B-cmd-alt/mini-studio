#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ASPECT_RATIOS, frameSize, RESOLUTIONS } from '../domain/types.ts'
import type { Creation, GenerationParams, Id, MediaKind } from '../domain/types.ts'
import { isFinal } from '../jobs/status.ts'
import { createInterface } from 'node:readline/promises'
import { approve, chatState, decline, sendMessage, startChat } from '../agent/session.ts'
import type { TurnHooks, TurnResult } from '../agent/session.ts'
import { renderRun, runEvals } from '../../evals/run.ts'
import { serveApi } from '../api/server.ts'
import { serveHttp, serveStdio } from '../mcp/server.ts'
import { renderTrace, summarizeTrace } from '../obs/trace.ts'
import { apiKeyFromEnv, openStudio } from '../studio.ts'
import type { Studio } from '../studio.ts'
import { StudioError } from '../util/errors.ts'
import { OPENROUTER_MODELS } from '../vendors/catalog.ts'
import { videoCatalogDrift } from '../vendors/drift.ts'
import { planFilm } from '../workflows/director.ts'
import { addShot, editCharacter, editLocation, editProject, editShot, removeShot, setReference } from '../workflows/edits.ts'
import { approveFilm, loadFilm, quoteFilm, renderFilm } from '../workflows/film.ts'
import type { FilmQuote } from '../workflows/film.ts'
import { boardFileSchema, planBoard, renderBoard } from '../workflows/board.ts'
import { composePicture } from '../workflows/compose.ts'
import type { Layer } from '../workflows/compose.ts'
import { clipProblems } from '../workflows/measure.ts'
import { CROSSFADE_S, describeReel, planReel, renderReel } from '../workflows/reel.ts'
import { creationView, filmView } from '../views.ts'
import { credits, spans, table } from './format.ts'

const HELP = `studio: a small chat-driven video studio

  studio account                              balance and recent ledger entries
  studio account grant <credits>              add credits

  studio model list [--kind image|video]      models, what they can do, what they cost
  studio model cost --model <id> [options]    price of one request, without making it
  studio model form <id>                      the parameters a model accepts
  studio model drift                          where the video catalog no longer agrees with the vendor's own list

  studio generate image "<prompt>" --model <id> [--image <file|asset>]... [--aspect-ratio 16:9] [--transparent]
                        --transparent leaves the background clear, for a figure to lay over a photograph
  studio generate video "<prompt>" --model <id> [--image <file|asset>] [--last-image <file|asset>]
                        [--duration 4] [--aspect-ratio 16:9] [--resolution 720p] [--audio] [--timeout 300]
                        --image is the picture the clip starts from, --last-image the one it ends on

  studio creation list [--type image|video] [--limit 20]
  studio creation get <id> | wait <id> | cancel <id>
  studio creation recover                     finish whatever an earlier run left open

  studio upload add <path>                    add a reference file
  studio upload list [--type image|video]
  studio project list

  studio film plan "<idea>" [--requirements "..."] [--style "..."] [--shots N]
  studio film show <project>                  script, cast, shots and their state
  studio film quote <project>                 what rendering would cost right now
  studio film render <project> --yes          approve the quote and render what is stale
  studio film shot <project> <n> [--description ...] [--camera ...] [--dialogue ...]
                    [--duration N] [--location NAME] [--characters "A,B"]
  studio film add-shot <project> --location NAME --description "..." --duration N [--at N]
  studio film remove-shot <project> <n>
  studio film character <project> <name> --description "..."
  studio film location <project> <name> --description "..."
  studio film ref <project> character|location <name> <file|asset>
  studio film set <project> [--style ...] [--resolution 720p] [--audio] [--video-model ID] ...
  studio film export <project> -o <file>

  studio reel <photo>... --model <id>         a film from your own photographs: rest on each, travel to the next,
              [--hold 5] [--travel 6]           joined as one take. Shows the clips and the price; --yes makes it.
              [--resolution 720p] [--aspect-ratio 3:4] [--retakes N] [--prompts <file.json>]
              --prompts: what moves in each photograph and how the camera gets to the next. If the file
              is not there yet the planner looks at the photographs and writes it, for you to edit.
              --retakes: extra takes allowed for a clip that fails its check (each costs that clip again)
  studio clip check <file|asset> [--image <first>] [--last-image <last>] [--kind hold|travel]
                                              measure a clip: starts and ends on its pictures, moves, no cut
  studio clip join <clip> <clip>... -o <film.mp4> [--fade 3,7]
                                              one film from clips made anywhere, in the order given. Clips cut to
                                              the next; --fade names the clips (counted from 1) that fade in instead.
                                              The film takes the first clip's shape unless --aspect-ratio and
                                              --resolution say otherwise.

  studio picture compose <photo> --layer <figure>@x,y,height[,flip][,mist]... [--crop x,y,width]
              [--aspect-ratio 3:4] [--resolution 720p] [-o <file.png>]
                                              lay drawn figures over a photograph without changing the photograph.
              x,y: where the figure's foot stands; height: how tall it is. All are fractions of the frame (0 to 1).
              A figure on a clear background is used as it is; one on plain paper has the paper taken out.
              flip: mirror the figure. mist: it is cloud or smoke drawn pale on dark paper, so thin wisps stay thin.
              --crop: use a part of the photograph, given as its left edge, top edge and width (fractions of it)
  studio board <file.json> [--model <id>]     a film made shot by shot from prepared pictures: each shot names the
              [--only id,id] [--retakes N]      picture it starts on, the one it ends on, what happens and for how long.
              [-o <folder>]                     Shows the shots and the price; --yes makes them. --only makes just those
                                              shots and joins nothing, for trying a few before paying for all.

  studio chat                                 talk to the director (interactive)
  studio chat --message "<text>" [--run ID]   one turn, for scripts; prints the run id to continue with
  studio chat --run ID --approve | --decline  answer the quote the director is waiting on
              [--project ID] [--auto CREDITS] open on an existing film; "just make it" up to a spending limit
  studio run list

  studio eval plan|agent|film [--case ID]     run the evals; adds a row to evals/scorecard.md
              [--chat-model ID] [--judge-model ID]

  studio serve [--port 4000]                  the HTTP API the web app in web/ talks to

  studio mcp                                  serve the studio as an MCP server on stdin/stdout
  studio mcp --http 3333                      or over HTTP at /mcp (set STUDIO_MCP_TOKEN to require a bearer token)
  studio trace <run>                          every model call, tool call and sub-agent of a chat

Global flags
  --json      machine-readable output on stdout (progress goes to stderr)
  --dry-run   show what would happen and what it would cost; change nothing
  --async     submit and return the id at once; pick it up with "creation wait"
  -o <dir>    also copy the result into this folder

Environment
  OPENROUTER_API_KEY   use real models. Without it everything runs on the free mock vendor.
  WAVESPEED_API_KEY    adds Kling 4.0 and MAGI-2, which OpenRouter does not serve
  STUDIO_HOME          where the database and media live (default ./data)
  STUDIO_VENDOR        mock | openrouter
  STUDIO_CHAT          real | offline. Default follows the vendor; "mock" with "real" is a real director over free media.
  STUDIO_CHAT_MODEL    chat model used for planning
`

const OPTIONS = {
  json: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  async: { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  help: { type: 'boolean', short: 'h' },
  audio: { type: 'boolean' },
  transparent: { type: 'boolean' },
  output: { type: 'string', short: 'o' },
  model: { type: 'string' },
  'image-model': { type: 'string' },
  'video-model': { type: 'string' },
  image: { type: 'string', multiple: true },
  'last-image': { type: 'string' },
  hold: { type: 'string' },
  travel: { type: 'string' },
  retakes: { type: 'string' },
  prompts: { type: 'string' },
  only: { type: 'string' },
  fade: { type: 'string' },
  layer: { type: 'string', multiple: true },
  crop: { type: 'string' },
  duration: { type: 'string' },
  'aspect-ratio': { type: 'string' },
  resolution: { type: 'string' },
  timeout: { type: 'string' },
  type: { type: 'string' },
  kind: { type: 'string' },
  limit: { type: 'string' },
  project: { type: 'string' },
  requirements: { type: 'string' },
  style: { type: 'string' },
  title: { type: 'string' },
  shots: { type: 'string' },
  description: { type: 'string' },
  camera: { type: 'string' },
  dialogue: { type: 'string' },
  location: { type: 'string' },
  characters: { type: 'string' },
  at: { type: 'string' },
  message: { type: 'string', short: 'm' },
  run: { type: 'string' },
  auto: { type: 'string' },
  approve: { type: 'boolean' },
  decline: { type: 'boolean' },
  http: { type: 'string' },
  port: { type: 'string' },
  case: { type: 'string' },
  'chat-model': { type: 'string' },
  'judge-model': { type: 'string' },
} as const

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values']

interface Context {
  studio: Studio
  args: string[]
  flags: Flags
  /** Progress lines. They go to stderr so stdout stays clean for --json. */
  progress: (line: string) => void
}

/** What a command gives back: `data` for --json, `text` for people. */
interface Result {
  data: unknown
  text: string
}

type Handler = (ctx: Context) => Result | Promise<Result>

// ---- argument helpers ---------------------------------------------------------

function need(value: string | undefined, what: string): string {
  if (!value) throw new StudioError('invalid_params', `Missing ${what}. Run "studio --help" for usage.`)
  return value
}

function int(value: string | undefined, what: string): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isInteger(parsed)) throw new StudioError('invalid_params', `${what} must be a whole number, got "${value}"`)
  return parsed
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], what: string): T | undefined {
  if (value === undefined) return undefined
  if (!allowed.includes(value as T)) {
    throw new StudioError('invalid_params', `${what} must be one of ${allowed.join(', ')}; got "${value}"`)
  }
  return value as T
}

const KINDS: readonly MediaKind[] = ['image', 'video']

/** An asset id, or a file path that is added as an upload first. */
function assetFrom(studio: Studio, ref: string): Id {
  return ref.startsWith('ast_') ? studio.store.getAsset(ref).id : studio.assets.importFile(ref).id
}

function paramsFrom(ctx: Context, kind: MediaKind, prompt: string): GenerationParams {
  const { flags, studio } = ctx
  const aspectRatio = oneOf(flags['aspect-ratio'], ASPECT_RATIOS, '--aspect-ratio') ?? '16:9'
  // A dry run must not change anything, so files are not imported for it.
  const images = flags['dry-run'] ? [] : (flags.image ?? []).map((ref) => assetFrom(studio, ref))
  if (kind === 'image') return { kind, prompt, aspectRatio, referenceAssetIds: images, ...(flags.transparent ? { transparent: true } : {}) }
  return {
    kind,
    prompt,
    aspectRatio,
    resolution: oneOf(flags.resolution, RESOLUTIONS, '--resolution') ?? '720p',
    durationS: int(flags.duration, '--duration') ?? 4,
    audio: flags.audio ?? false,
    firstFrameAssetId: images[0] ?? null,
    lastFrameAssetId: flags['last-image'] && !flags['dry-run'] ? assetFrom(studio, flags['last-image']) : null,
    referenceAssetIds: [],
  }
}

// ---- views --------------------------------------------------------------------

function creationResult(ctx: Context, creation: Creation): Result {
  const view = creationView(ctx.studio, creation)
  if (view.file && ctx.flags.output) {
    mkdirSync(ctx.flags.output, { recursive: true })
    const copy = join(ctx.flags.output, `${view.id}${view.file.slice(view.file.lastIndexOf('.'))}`)
    copyFileSync(view.file, copy)
    view.file = resolve(copy)
  }
  const lines = [`${view.id}  ${view.status}  ${view.kind}  ${view.model}  ${credits(view.credits)}`]
  if (view.file) lines.push(view.file)
  if (view.error) lines.push(`error: ${view.error}`)
  if (!isFinal(creation.status)) lines.push(`Still running. Pick it up with: studio creation wait ${view.id}`)
  return { data: view, text: lines.join('\n') }
}

function filmResult(studio: Studio, projectId: Id): Result {
  const view = filmView(studio, projectId)
  const text = [
    `${view.title}  (${view.id})`,
    `Style: ${view.style}`,
    `${view.settings.aspectRatio}, ${view.settings.resolution}, ${view.settings.audio ? 'with audio' : 'silent'}, ` +
      `${view.settings.imageModel} + ${view.settings.videoModel}`,
    '',
    'Script',
    ...view.script.split('\n').map((line) => `  ${line}`),
    '',
    'Cast',
    ...view.characters.map((c) => `  ${c.name}: ${c.description}`),
    'Locations',
    ...view.locations.map((l) => `  ${l.name}: ${l.description}`),
    '',
    table(
      ['#', 'sec', 'place', 'who', 'picture', 'clip', 'what happens'],
      view.shots.map((s) => [s.shot, s.durationS, s.location, s.characters.join(', '), s.keyframe, s.clip, s.description]),
    ),
    '',
    `${view.shots.length} shots, ${view.totalSeconds}s. Spent ${view.spentCredits} of ${credits(view.budgetCredits)} approved.`,
    ...(view.final ? [`Final cut: ${view.final}`] : []),
    ...view.problems.map((problem) => `problem: ${problem}`),
  ].join('\n')
  return { data: view, text }
}

function quoteResult(quote: FilmQuote): Result {
  const text =
    quote.steps.length === 0
      ? 'Everything is up to date. Nothing to render.'
      : [
          table(
            ['step', 'model', 'credits'],
            quote.steps.map((step) => [step.label, step.modelId, step.credits]),
          ),
          '',
          `Total: ${credits(quote.credits)} for ${quote.steps.length} steps.`,
          quote.approved
            ? 'Covered by the approved budget.'
            : `Not approved yet (${Math.max(quote.budget - quote.spent, 0)} credits of budget left).`,
        ].join('\n')
  return { data: quote, text }
}

// ---- commands -----------------------------------------------------------------

const commands: Record<string, Handler> = {
  account({ studio }) {
    const ledger = studio.store.listLedger(10)
    const balance = studio.credits.balance()
    return {
      data: { balance, vendor: studio.vendor, home: studio.home, chatModel: studio.chat.id, ledger },
      text: [
        `Balance: ${credits(balance)}   (vendor: ${studio.vendor}, planner: ${studio.chat.id}, home: ${studio.home})`,
        '',
        table(
          ['when', 'type', 'amount', 'creation'],
          ledger.map((entry) => [entry.createdAt.slice(0, 19), entry.type, entry.amount, entry.creationId ?? entry.note ?? '']),
        ),
      ].join('\n'),
    }
  },

  'account grant'({ studio, args }) {
    const amount = int(need(args[0], 'the number of credits'), 'credits') as number
    studio.credits.grant(amount, 'granted from the CLI')
    return { data: { balance: studio.credits.balance() }, text: `Balance: ${credits(studio.credits.balance())}` }
  },

  'model list'({ studio, flags }) {
    const models = studio.registry.listModels(oneOf(flags.kind, KINDS, '--kind'))
    return {
      data: models,
      text: table(
        ['id', 'kind', 'price', 'limits'],
        models.map((model) =>
          model.kind === 'image'
            ? [
                model.id,
                'image',
                `$${model.usdPerImage}/image`,
                `up to ${model.maxReferences} reference images, ${model.aspectRatios.join(' ')}${model.transparent ? ', clear background' : ''}`,
              ]
            : [
                model.id,
                'video',
                Object.entries(model.usdPerSecond).map(([res, price]) => `${res} $${price.silent}/s`).join(', '),
                `${spans(model.durations)}s, ${model.aspectRatios.join(' ')}${model.firstFrame ? ', first frame' : ''}${model.lastFrame ? ', last frame' : ''}${model.audio ? ', audio' : ''}`,
              ],
        ),
      ),
    }
  },

  'model cost'(ctx) {
    const model = ctx.studio.registry.model(need(ctx.flags.model, '--model'))
    const quote = ctx.studio.creations.quote(model.id, paramsFrom({ ...ctx, flags: { ...ctx.flags, image: [] } }, model.kind, '-'))
    return { data: quote, text: `${quote.modelId}: ${credits(quote.credits)} ($${quote.usd.toFixed(3)})` }
  },

  'model form'({ studio, args }) {
    const model = studio.registry.model(need(args[0], 'the model id'))
    const form =
      model.kind === 'image'
        ? { prompt: 'text', 'aspect-ratio': model.aspectRatios, image: `0 to ${model.maxReferences} reference images` }
        : {
            prompt: 'text',
            duration: model.durations,
            resolution: Object.keys(model.usdPerSecond),
            'aspect-ratio': model.aspectRatios,
            audio: model.audio ? [false, true] : [false],
            image: model.firstFrame ? 'optional first frame' : 'not supported',
            'last-image': model.lastFrame ? 'optional last frame (with --image)' : 'not supported',
          }
    return {
      data: { model: model.id, kind: model.kind, form },
      text: [`${model.id} (${model.kind})`, ...Object.entries(form).map(([key, value]) => `  --${key}: ${Array.isArray(value) ? value.join(' | ') : value}`)].join('\n'),
    }
  },

  async 'model drift'() {
    const apiKey = apiKeyFromEnv()
    if (!apiKey) throw new StudioError('config', 'Comparing with the vendor needs OPENROUTER_API_KEY')
    const drift = await videoCatalogDrift(OPENROUTER_MODELS, { apiKey })
    return {
      data: drift,
      text: [
        ...(drift.differences.length === 0 ? ['The video catalog agrees with the vendor.'] : drift.differences),
        ...(drift.unlisted.length === 0 ? [] : ['', `Served by the vendor and not in the catalog: ${drift.unlisted.join(', ')}`]),
      ].join('\n'),
    }
  },

  'generate image': (ctx) => generate(ctx, 'image'),
  'generate video': (ctx) => generate(ctx, 'video'),

  async reel({ studio, args, flags, progress }) {
    if (args.length === 0) throw new StudioError('invalid_params', 'Give the photographs, in playing order.')
    const photos = args.map((ref) => assetFrom(studio, ref))
    let prompts: { holds?: string[]; travels?: string[] } = {}
    if (flags.prompts && existsSync(flags.prompts)) {
      prompts = JSON.parse(readFileSync(flags.prompts, 'utf8')) as typeof prompts
    } else if (flags.prompts) {
      progress(`Looking at the photographs with ${studio.chat.id}...`)
      prompts = await describeReel(studio.chat, photos.map((id) => studio.assets.read(id)))
      writeFileSync(flags.prompts, `${JSON.stringify(prompts, null, 2)}\n`)
      progress(`Wrote ${flags.prompts}. Edit it to change what moves or how the camera travels.`)
    }
    const plan = await planReel(studio, {
      photos,
      videoModel: need(flags.model, '--model'),
      resolution: oneOf(flags.resolution, RESOLUTIONS, '--resolution'),
      aspectRatio: oneOf(flags['aspect-ratio'], ASPECT_RATIOS, '--aspect-ratio'),
      holdS: int(flags.hold, '--hold'),
      travelS: int(flags.travel, '--travel'),
      ...prompts,
    })
    const retakes = int(flags.retakes, '--retakes') ?? 0
    const shown = [
      table(['clip', 'sec', 'credits', 'prompt'], plan.steps.map((step) => [step.label, step.params.durationS, step.credits, step.params.prompt])),
      '',
      `${plan.steps.length} clips with ${plan.videoModel}, ${plan.aspectRatio} at ${plan.resolution}: a film of about ${plan.seconds}s for ${credits(plan.credits)}` +
        (retakes > 0 ? `, and up to ${credits(plan.credits * retakes)} more if clips need retakes.` : '.'),
    ].join('\n')
    if (flags['dry-run'] || !flags.yes) {
      return { data: { rendered: false, plan }, text: `${shown}\nNothing was made. Add --yes to approve this and make it.` }
    }

    const timeoutMs = (int(flags.timeout, '--timeout') ?? 900) * 1000
    const report = await renderReel(studio, plan, {
      retakes,
      timeoutMs,
      onEvent(event) {
        if (event.type !== 'step_finished') return
        const { result } = event
        progress(`${result.status.padEnd(7)} ${result.step.label}${[result.error, ...result.problems].filter(Boolean).map((note) => `: ${note}`).join('')}`)
      },
    })
    let final = report.finalAssetId ? studio.assets.pathOf(studio.store.getAsset(report.finalAssetId)) : null
    if (final && flags.output) {
      mkdirSync(flags.output, { recursive: true })
      const copy = join(flags.output, 'reel.mp4')
      copyFileSync(final, copy)
      final = resolve(copy)
    }
    const flagged = report.results.filter((result) => result.problems.length > 0 || result.status === 'failed')
    return {
      data: { rendered: true, plan, report, final },
      text: [
        `${report.results.filter((result) => result.status === 'done').length} of ${report.results.length} clips made, ${credits(report.credits)} charged.`,
        ...flagged.map((result) => `  ${result.step.label}: ${[result.error, ...result.problems].filter(Boolean).join('; ')}`),
        final ? `Film: ${final}` : 'No film yet: run the same command again to make the clips that failed.',
      ].join('\n'),
    }
  },

  async 'picture compose'({ studio, args, flags }) {
    const base = need(args[0], 'the photograph: a file or an asset id')
    const pathOf = (ref: string) => (ref.startsWith('ast_') ? studio.assets.pathOf(studio.store.getAsset(ref)) : ref)
    const layers = (flags.layer ?? []).map((text): Layer => {
      const at = text.lastIndexOf('@')
      const [x, y, height, ...marks] = at < 0 ? [] : text.slice(at + 1).split(',')
      const place = [x, y, height].map(Number)
      if (at < 1 || place.some((value) => !Number.isFinite(value)) || marks.some((mark) => mark !== 'flip' && mark !== 'mist')) {
        throw new StudioError('invalid_params', `--layer is <figure>@x,y,height[,flip][,mist], with numbers from 0 to 1. Got "${text}"`)
      }
      return { path: pathOf(text.slice(0, at)), x: place[0] as number, y: place[1] as number, height: place[2] as number, flip: marks.includes('flip'), mist: marks.includes('mist') }
    })
    if (layers.length === 0) throw new StudioError('invalid_params', 'Give at least one --layer <figure>@x,y,height')
    const crop = flags.crop?.split(',').map(Number)
    if (crop && (crop.length !== 3 || crop.some((value) => !Number.isFinite(value)))) {
      throw new StudioError('invalid_params', `--crop is x,y,width, with numbers from 0 to 1. Got "${flags.crop}"`)
    }
    const frame = frameSize({
      aspectRatio: oneOf(flags['aspect-ratio'], ASPECT_RATIOS, '--aspect-ratio') ?? '3:4',
      resolution: oneOf(flags.resolution, RESOLUTIONS, '--resolution') ?? '720p',
    })
    const media = await composePicture(pathOf(base), frame, layers, crop && { x: crop[0] as number, y: crop[1] as number, width: crop[2] as number })
    const asset = studio.assets.save(media, 'upload')
    let file = studio.assets.pathOf(asset)
    if (flags.output) {
      mkdirSync(dirname(resolve(flags.output)), { recursive: true })
      copyFileSync(file, flags.output)
      file = resolve(flags.output)
    }
    return { data: { assetId: asset.id, file, ...frame }, text: `${asset.id}  ${frame.width}x${frame.height}\n${file}` }
  },

  async board({ studio, args, flags, progress }) {
    const file = need(args[0], 'the board file')
    const folder = dirname(resolve(file))
    const parsed = boardFileSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')))
    if (!parsed.success) throw new StudioError('invalid_params', `${file} is not a board: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`)
    const board = parsed.data
    const picture = (ref: string) => assetFrom(studio, ref.startsWith('ast_') || isAbsolute(ref) ? ref : join(folder, ref))
    const plan = await planBoard(studio, {
      ...board,
      videoModel: flags.model ?? board.videoModel,
      resolution: oneOf(flags.resolution, RESOLUTIONS, '--resolution') ?? board.resolution,
      aspectRatio: oneOf(flags['aspect-ratio'], ASPECT_RATIOS, '--aspect-ratio') ?? board.aspectRatio,
      // --model is for trying the same board on another model, so it wins over a shot's own choice too.
      shots: board.shots.map((shot) => ({ ...shot, model: flags.model ?? shot.model, first: picture(shot.first), last: shot.last ? picture(shot.last) : undefined })),
    })
    const only = flags.only?.split(',').map((id) => id.trim()).filter(Boolean)
    const chosen = only ? plan.shots.filter((shot) => only.includes(shot.id)) : plan.shots
    const price = chosen.reduce((sum, shot) => sum + shot.credits, 0)
    const retakes = int(flags.retakes, '--retakes') ?? 0
    const shown = [
      table(
        ['shot', 'join', 'sec', 'credits', 'model', 'ends on', 'prompt'],
        chosen.map((shot) => [shot.id, shot.join, shot.params.durationS, shot.credits, shot.model, shot.params.lastFrameAssetId ? 'a picture' : '', shot.params.prompt]),
      ),
      '',
      (only
        ? `${chosen.length} of ${plan.shots.length} shots, ${plan.aspectRatio} at ${plan.resolution}, not joined: ${credits(price)}`
        : `${plan.shots.length} shots, ${plan.aspectRatio} at ${plan.resolution}: a film of about ${plan.seconds}s for ${credits(price)}`) +
        (retakes > 0 ? `, and up to ${credits(price * retakes)} more if shots need retakes.` : '.'),
    ].join('\n')
    if (flags['dry-run'] || !flags.yes) {
      return { data: { rendered: false, plan }, text: `${shown}\nNothing was made. Add --yes to approve this and make it.` }
    }

    const report = await renderBoard(studio, plan, {
      only,
      retakes,
      timeoutMs: (int(flags.timeout, '--timeout') ?? 900) * 1000,
      onEvent(event) {
        if (event.type !== 'step_finished') return
        const { result } = event
        progress(`${result.status.padEnd(7)} ${result.step.label}${[result.error, ...result.problems].filter(Boolean).map((note) => `: ${note}`).join('')}`)
      },
    })
    let final = report.finalAssetId ? studio.assets.pathOf(studio.store.getAsset(report.finalAssetId)) : null
    if (flags.output) {
      mkdirSync(flags.output, { recursive: true })
      chosen.forEach((shot, i) => {
        const assetId = report.results[i]?.assetId
        if (assetId) copyFileSync(studio.assets.pathOf(studio.store.getAsset(assetId)), join(flags.output as string, `${shot.id}.mp4`))
      })
      if (final) {
        copyFileSync(final, join(flags.output, 'board.mp4'))
        final = resolve(join(flags.output, 'board.mp4'))
      }
    }
    const flagged = report.results.filter((result) => result.problems.length > 0 || result.status === 'failed')
    return {
      data: { rendered: true, plan, report, final },
      text: [
        `${report.results.filter((result) => result.status === 'done').length} of ${report.results.length} shots made, ${credits(report.credits)} charged.`,
        ...flagged.map((result) => `  ${result.step.label}: ${[result.error, ...result.problems].filter(Boolean).join('; ')}`),
        final ? `Film: ${final}` : only ? `Shots only${flags.output ? `, in ${resolve(flags.output)}` : ''}: nothing was joined.` : 'No film yet: run the same command again to make the shots that failed.',
      ].join('\n'),
    }
  },

  async 'clip check'({ studio, args, flags }) {
    if (!studio.measureClip) throw new StudioError('config', 'ffmpeg is needed to measure a clip, and it is not installed')
    const pathOf = (ref: string) => (ref.startsWith('ast_') ? studio.assets.pathOf(studio.store.getAsset(ref)) : ref)
    const expect = {
      first: flags.image?.[0] ? pathOf(flags.image[0]) : undefined,
      last: flags['last-image'] ? pathOf(flags['last-image']) : undefined,
      kind: oneOf(flags.kind, ['hold', 'travel'] as const, '--kind'),
    }
    const measure = await studio.measureClip(pathOf(need(args[0], 'a clip file or asset id')), expect)
    const problems = clipProblems(measure, expect)
    return {
      data: { ...measure, problems },
      text: [
        `${measure.width}x${measure.height}, ${measure.frames} frames at ${measure.fps} fps`,
        ...(measure.startOff === null ? [] : [`starts ${measure.startOff}% off its first picture`]),
        ...(measure.endOff === null ? [] : [`ends ${measure.endOff}% off its last picture`]),
        `motion ${measure.motion}% a frame (${measure.busiest}% in the part that moves most), ${measure.drift}% of the frame changed from first to last`,
        ...(measure.frozenTail > 0 ? [`the last ${measure.frozenTail + 1} frames are identical`] : []),
        problems.length === 0 ? 'Nothing wrong found.' : problems.map((problem) => `problem: ${problem}`).join('\n'),
      ].join('\n'),
    }
  },

  async 'clip join'({ studio, args, flags }) {
    if (!studio.measureClip) throw new StudioError('config', 'ffmpeg is needed to join clips, and it is not installed')
    const pathOf = (ref: string) => (ref.startsWith('ast_') ? studio.assets.pathOf(studio.store.getAsset(ref)) : ref)
    const clips = args.map(pathOf)
    if (clips.length < 2) throw new StudioError('invalid_params', 'Give at least two clips to join')
    const output = need(flags.output, '-o <film.mp4>')
    const fades = (flags.fade?.split(',') ?? []).map((text) => int(text.trim(), '--fade') ?? 0)
    const wrong = fades.find((position) => position < 2 || position > clips.length)
    if (wrong !== undefined) throw new StudioError('invalid_params', `--fade counts clips from 1, and the first clip has nothing to fade in from. Got ${wrong} with ${clips.length} clips`)
    const aspectRatio = oneOf(flags['aspect-ratio'], ASPECT_RATIOS, '--aspect-ratio')
    const resolution = oneOf(flags.resolution, RESOLUTIONS, '--resolution')
    const first = await studio.measureClip(clips[0] as string, {})
    // Encoders want even sides.
    const frame = aspectRatio || resolution ? frameSize({ aspectRatio: aspectRatio ?? '16:9', resolution: resolution ?? '720p' }) : { width: first.width - (first.width % 2), height: first.height - (first.height % 2) }
    const cuts = clips.slice(1).map((_, i) => !fades.includes(i + 2))
    const media = await studio.assembler.concat(clips, frame, { crossfadeS: CROSSFADE_S, cuts })
    mkdirSync(dirname(resolve(output)), { recursive: true })
    writeFileSync(output, media.bytes)
    return {
      data: { file: resolve(output), clips: clips.length, fades: fades.length, ...frame },
      text: `${clips.length} clips, ${fades.length} of the joins faded, ${frame.width}x${frame.height}\n${resolve(output)}`,
    }
  },

  'creation list'({ studio, flags }) {
    const creations = studio.store.listCreations({ kind: oneOf(flags.type, KINDS, '--type'), limit: int(flags.limit, '--limit') ?? 20 })
    const views = creations.map((creation) => creationView(studio, creation))
    return {
      data: views,
      text: table(
        ['id', 'status', 'kind', 'model', 'credits', 'prompt'],
        views.map((v) => [v.id, v.status, v.kind, v.model, v.credits, v.prompt.slice(0, 50)]),
      ),
    }
  },

  'creation get': (ctx) => creationResult(ctx, ctx.studio.store.getCreation(need(ctx.args[0], 'the creation id'))),

  async 'creation wait'(ctx) {
    const timeoutMs = (int(ctx.flags.timeout, '--timeout') ?? 300) * 1000
    return creationResult(ctx, await ctx.studio.creations.wait(need(ctx.args[0], 'the creation id'), { timeoutMs }))
  },

  'creation cancel': (ctx) => creationResult(ctx, ctx.studio.creations.cancel(need(ctx.args[0], 'the creation id'))),

  async 'creation recover'({ studio }) {
    const views = (await studio.creations.recover()).map((creation) => creationView(studio, creation))
    return {
      data: views,
      text: views.length === 0 ? 'Nothing was left open.' : views.map((v) => `${v.id}  ${v.status}`).join('\n'),
    }
  },

  'upload add'({ studio, args }) {
    const asset = studio.assets.importFile(need(args[0], 'a file path'))
    return { data: asset, text: `${asset.id}  ${asset.kind}  ${basename(studio.assets.pathOf(asset))}` }
  },

  'upload list'({ studio, flags }) {
    const assets = studio.store.listAssets({ kind: oneOf(flags.type, KINDS, '--type'), source: 'upload' })
    return { data: assets, text: table(['id', 'kind', 'bytes', 'added'], assets.map((a) => [a.id, a.kind, a.bytes, a.createdAt.slice(0, 19)])) }
  },

  'project list'({ studio }) {
    const projects = studio.store.listProjects()
    return {
      data: projects,
      text: table(
        ['id', 'title', 'shots', 'spent', 'final cut'],
        projects.map((p) => [p.id, p.title, studio.store.listShots(p.id).length, studio.store.projectSpend(p.id), p.finalAssetId ? 'yes' : 'no']),
      ),
    }
  },

  async 'film plan'({ studio, args, flags, progress }) {
    progress(`Planning with ${studio.chat.id}...`)
    const { film, usage } = await planFilm(studio, {
      idea: need(args[0], 'the idea'),
      requirements: flags.requirements,
      style: flags.style,
      shots: int(flags.shots, '--shots'),
      aspectRatio: oneOf(flags['aspect-ratio'], ASPECT_RATIOS, '--aspect-ratio'),
      resolution: oneOf(flags.resolution, RESOLUTIONS, '--resolution'),
      audio: flags.audio,
      imageModel: flags['image-model'] ?? studio.defaults.imageModel,
      videoModel: flags['video-model'] ?? studio.defaults.videoModel,
    })
    const result = filmResult(studio, film.project.id)
    const quote = quoteFilm(studio, film.project.id)
    return {
      data: { ...(result.data as object), quoteCredits: quote.credits, planningCostUsd: usage.costUsd },
      text: `${result.text}\n\nRendering this would cost ${credits(quote.credits)}. Next: studio film render ${film.project.id} --yes`,
    }
  },

  'film show': ({ studio, args }) => filmResult(studio, need(args[0], 'the project id')),

  'film quote': ({ studio, args }) => quoteResult(quoteFilm(studio, need(args[0], 'the project id'))),

  async 'film render'({ studio, args, flags, progress }) {
    const projectId = need(args[0], 'the project id')
    const quote = quoteFilm(studio, projectId)
    if (flags['dry-run'] || (!quote.approved && !flags.yes)) {
      const shown = quoteResult(quote)
      const hint = quote.approved || quote.steps.length === 0 ? '' : '\nNothing was rendered. Add --yes to approve this and render.'
      return { data: { rendered: false, quote }, text: shown.text + hint }
    }
    // --yes is the user's approval of the quote that was just computed.
    if (!quote.approved) approveFilm(studio, projectId)
    const report = await renderFilm(studio, projectId, {
      onEvent(event) {
        if (event.type === 'step_finished') {
          const { result } = event
          progress(`${result.status.padEnd(7)} ${result.step.label}${result.error ? `: ${result.error}` : ''}`)
        }
      },
    })
    const view = filmView(studio, projectId)
    const failed = report.results.filter((result) => result.status !== 'done')
    return {
      data: { rendered: true, report, final: view.final },
      text: [
        `${report.results.length - failed.length} steps done, ${failed.length} not done, ${credits(report.credits)} charged.`,
        ...failed.map((result) => `  ${result.status}: ${result.step.label}: ${result.error}`),
        view.final ? `Final cut: ${view.final}` : 'No final cut yet: run render again once the failed steps are fixed.',
      ].join('\n'),
    }
  },

  'film shot'({ studio, args, flags }) {
    const projectId = need(args[0], 'the project id')
    editShot(studio, projectId, int(need(args[1], 'the shot number'), 'the shot number') as number, {
      description: flags.description,
      camera: flags.camera,
      dialogue: flags.dialogue,
      durationS: int(flags.duration, '--duration'),
      location: flags.location,
      characters: flags.characters?.split(',').map((name) => name.trim()).filter(Boolean),
    })
    return afterEdit(studio, projectId)
  },

  'film add-shot'({ studio, args, flags }) {
    const projectId = need(args[0], 'the project id')
    addShot(
      studio,
      projectId,
      {
        location: need(flags.location, '--location'),
        characters: flags.characters?.split(',').map((name) => name.trim()).filter(Boolean) ?? [],
        description: need(flags.description, '--description'),
        camera: flags.camera,
        dialogue: flags.dialogue,
        durationS: int(need(flags.duration, '--duration'), '--duration') as number,
      },
      int(flags.at, '--at'),
    )
    return afterEdit(studio, projectId)
  },

  'film remove-shot'({ studio, args }) {
    const projectId = need(args[0], 'the project id')
    removeShot(studio, projectId, int(need(args[1], 'the shot number'), 'the shot number') as number)
    return afterEdit(studio, projectId)
  },

  'film character'({ studio, args, flags }) {
    const projectId = need(args[0], 'the project id')
    editCharacter(studio, projectId, need(args[1], 'the character name'), { description: need(flags.description, '--description') })
    return afterEdit(studio, projectId)
  },

  'film location'({ studio, args, flags }) {
    const projectId = need(args[0], 'the project id')
    editLocation(studio, projectId, need(args[1], 'the location name'), { description: need(flags.description, '--description') })
    return afterEdit(studio, projectId)
  },

  'film ref'({ studio, args }) {
    const projectId = need(args[0], 'the project id')
    const kind = oneOf(need(args[1], '"character" or "location"'), ['character', 'location'] as const, 'the kind') as 'character' | 'location'
    setReference(studio, projectId, kind, need(args[2], 'the name'), assetFrom(studio, need(args[3], 'a file or asset id')))
    return afterEdit(studio, projectId)
  },

  'film set'({ studio, args, flags }) {
    const projectId = need(args[0], 'the project id')
    editProject(studio, projectId, {
      title: flags.title,
      style: flags.style,
      aspectRatio: oneOf(flags['aspect-ratio'], ASPECT_RATIOS, '--aspect-ratio'),
      resolution: oneOf(flags.resolution, RESOLUTIONS, '--resolution'),
      audio: flags.audio,
      imageModel: flags['image-model'],
      videoModel: flags['video-model'],
    })
    return afterEdit(studio, projectId)
  },

  chat: (ctx) => chat(ctx),

  async eval({ args, flags, progress }) {
    const level = oneOf(need(args[0], 'the level: plan, agent or film'), ['plan', 'agent', 'film'] as const, 'the level') ?? 'plan'
    const run = await runEvals(level, {
      only: flags.case,
      chatModel: flags['chat-model'],
      judgeModel: flags['judge-model'],
      onProgress: progress,
    })
    return { data: run, text: renderRun(run) }
  },

  'run list'({ studio }) {
    const runs = studio.store.listRuns({ limit: 20 })
    return {
      data: runs,
      text: table(
        ['id', 'status', 'film', 'updated'],
        runs.map((run) => [run.id, run.status, run.projectId ?? '', run.updatedAt.slice(0, 19)]),
      ),
    }
  },

  trace({ studio, args }) {
    const runId = need(args[0], 'the run id')
    studio.store.getRun(runId)
    const summary = summarizeTrace(studio.store, runId)
    return {
      data: { summary, events: studio.store.listEvents(runId) },
      text: [
        renderTrace(studio.store, runId),
        '',
        `${summary.llmCalls} model calls, ${summary.toolCalls} tool calls, ${summary.errors} errors, ` +
          `${summary.inputTokens}+${summary.outputTokens} tokens, $${summary.costUsd.toFixed(4)}, ${(summary.durationMs / 1000).toFixed(1)}s`,
      ].join('\n'),
    }
  },

  'film export'({ studio, args, flags }) {
    const film = loadFilm(studio.store, need(args[0], 'the project id'))
    if (!film.project.finalAssetId) throw new StudioError('not_found', 'This film has no final cut yet. Render it first.')
    const target = resolve(need(flags.output, '-o <file>'))
    copyFileSync(studio.assets.pathOf(studio.store.getAsset(film.project.finalAssetId)), target)
    return { data: { file: target }, text: target }
  },
}

async function generate(ctx: Context, kind: MediaKind): Promise<Result> {
  const { studio, flags } = ctx
  const modelId = need(flags.model, '--model')
  const params = paramsFrom(ctx, kind, need(ctx.args[0], 'the prompt'))
  if (flags['dry-run']) {
    const quote = studio.creations.quote(modelId, params)
    return {
      data: { dryRun: true, quote, params },
      text: `Would run ${modelId} for ${credits(quote.credits)} ($${quote.usd.toFixed(3)}). Balance: ${credits(studio.credits.balance())}. Nothing was created.`,
    }
  }
  const created = studio.creations.create({ modelId, params, projectId: flags.project })
  if (flags.async) return creationResult(ctx, await studio.creations.advance(created.id))
  ctx.progress(`${created.id} submitted to ${modelId}, waiting...`)
  const timeoutMs = (int(flags.timeout, '--timeout') ?? 300) * 1000
  return creationResult(ctx, await studio.creations.wait(created.id, { timeoutMs }))
}

// ---- chat ---------------------------------------------------------------------

function turnResult(result: TurnResult): Result {
  const lines = [result.reply]
  if (result.pending) {
    lines.push('', `Waiting for your answer: ${credits(result.pending.credits)} for ${result.pending.steps.length} steps.`)
    lines.push(`  studio chat --run ${result.runId} --approve     (or --decline, or --message "...")`)
  } else {
    lines.push('', `Continue with: studio chat --run ${result.runId} --message "..."`)
  }
  return { data: result, text: lines.join('\n') }
}

async function chat(ctx: Context): Promise<Result> {
  const { studio, flags, progress } = ctx
  // What the director is doing, as it happens: tool calls, sub-agents, render steps.
  const hooks: TurnHooks = {
    onSpan(notice) {
      if (notice.phase === 'start' && (notice.type === 'tool' || notice.type === 'agent')) {
        progress(`  ${notice.type === 'tool' ? '-' : '  >'} ${notice.name}`)
      }
    },
    onRender(event) {
      if (event.type === 'step_finished') progress(`      ${event.result.status} ${event.result.step.label}`)
    },
  }
  const runId =
    flags.run ??
    startChat(studio, {
      projectId: flags.project,
      mode: flags.auto ? 'auto' : 'guide',
      autoApproveCredits: int(flags.auto, '--auto') ?? 0,
    }).id

  if (flags.approve) return turnResult(await approve(studio, runId, hooks))
  if (flags.decline) return turnResult(await decline(studio, runId, flags.message ?? '', hooks))
  if (flags.message) return turnResult(await sendMessage(studio, runId, flags.message, hooks))

  // Interactive: read lines until /quit.
  const lines = createInterface({ input: process.stdin, output: process.stderr })
  progress(`Chat ${runId}. Type your idea. /approve and /decline answer a quote, /quit leaves.`)
  let last: TurnResult | null = null
  try {
    for (;;) {
      const text = (await lines.question(chatState(studio, runId).pending ? 'approve? > ' : '> ')).trim()
      if (text === '/quit' || text === '/exit') break
      if (text === '') continue
      try {
        if (text === '/approve') last = await approve(studio, runId, hooks)
        else if (text === '/decline') last = await decline(studio, runId, '', hooks)
        else last = await sendMessage(studio, runId, text, hooks)
        process.stdout.write(`\n${last.reply}\n\n`)
        if (last.pending) {
          progress(`Quote: ${credits(last.pending.credits)} for ${last.pending.steps.length} steps. /approve or /decline`)
        }
      } catch (err) {
        progress(`error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  } finally {
    lines.close()
  }
  return { data: last ?? { runId }, text: `Chat saved as ${runId}. See what it did with: studio trace ${runId}` }
}

/** After an edit, say what it made stale and what bringing it up to date costs. */
function afterEdit(studio: Studio, projectId: Id): Result {
  const quote = quoteFilm(studio, projectId)
  const stale = quote.steps.map((step) => step.label)
  return {
    data: { projectId, stale, credits: quote.credits },
    text:
      stale.length === 0
        ? 'Saved. Nothing needs re-rendering.'
        : `Saved. Now stale: ${stale.join(', ')}. Re-rendering costs ${credits(quote.credits)}.`,
  }
}

// ---- entry point --------------------------------------------------------------

export async function main(argv: string[]): Promise<number> {
  let json = argv.includes('--json')
  try {
    const { values: flags, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true })
    json = flags.json ?? false
    if (flags.help || positionals.length === 0) {
      process.stdout.write(HELP)
      return 0
    }
    if (positionals[0] === 'mcp') {
      // stdout belongs to the protocol here, so nothing else may be printed to it.
      const studio = openStudio()
      const port = int(flags.http, '--http')
      if (port === undefined) {
        await serveStdio(studio)
        return 0
      }
      await serveHttp(studio, { port, token: process.env['STUDIO_MCP_TOKEN'] })
      process.stderr.write('MCP server listening on http://127.0.0.1:' + port + '/mcp\n')
      return await new Promise<number>(() => {})
    }
    if (positionals[0] === 'serve') {
      const port = int(flags.port, '--port') ?? 4000
      const origins = process.env['STUDIO_WEB_ORIGIN']?.split(',').map((origin) => origin.trim())
      await serveApi(openStudio(), { port, webOrigins: origins })
      process.stderr.write('Studio API listening on http://127.0.0.1:' + port + '\n')
      return await new Promise<number>(() => {})
    }
    const two = positionals.slice(0, 2).join(' ')
    const one = positionals[0] as string
    const [handler, args] = commands[two] ? [commands[two], positionals.slice(2)] : [commands[one], positionals.slice(1)]
    if (!handler) throw new StudioError('invalid_params', `Unknown command "${two}". Run "studio --help".`)

    const studio = openStudio()
    const result = await handler({ studio, args, flags, progress: (line) => process.stderr.write(`${line}\n`) })
    process.stdout.write(json ? `${JSON.stringify(result.data, null, 2)}\n` : `${result.text}\n`)
    // A generation that ended in failure is a failed command, even though the command itself ran.
    const status = (result.data as { status?: string } | null)?.status
    return status === 'failed' ? 1 : 0
  } catch (err) {
    const code = err instanceof StudioError ? err.code : 'error'
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(json ? `${JSON.stringify({ error: { code, message } })}\n` : `error: ${message}\n`)
    return 1
  }
}

process.exitCode = await main(process.argv.slice(2))
