import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { AssetStore } from './domain/assets.ts'
import type { Media } from './domain/assets.ts'
import { Store } from './domain/store.ts'
import { frameSize } from './domain/types.ts'
import { Creations } from './jobs/creations.ts'
import { Credits } from './jobs/credits.ts'
import { OfflineChat } from './llm/offline.ts'
import { OpenRouterChat } from './llm/openrouter.ts'
import type { ChatModel } from './llm/types.ts'
import { MOCK_MODELS, OPENROUTER_MODELS, WAVESPEED_MODELS } from './vendors/catalog.ts'
import { MockProvider } from './vendors/mock.ts'
import { OpenRouterProvider } from './vendors/openrouter.ts'
import { Registry } from './vendors/registry.ts'
import { WaveSpeedProvider } from './vendors/wavespeed.ts'
import { colorClip, FfmpegAssembler, ffmpegAvailable, fitPicture, MissingAssembler, sampleFrames, sizeOf } from './workflows/ffmpeg.ts'
import { measureClip } from './workflows/measure.ts'
import type { ReelDeps } from './workflows/reel.ts'

export type VendorMode = 'mock' | 'openrouter'

export interface StudioOptions {
  /** Folder that holds the database and the media files. Default: $STUDIO_HOME or ./data */
  home?: string
  /** Which models new films use. Default: openrouter when a key is set, otherwise mock. */
  vendor?: VendorMode
  apiKey?: string
  chatModel?: string
  /** Use this chat model instead of building one. Evals use it to run a real planner over the free mock vendor. */
  chat?: ChatModel
  /** Credits granted to a brand-new account. */
  welcomeCredits?: number
}

/** Everything wired together. The CLI, the MCP server, the agent and the web app all start from one of these. */
export interface Studio extends ReelDeps {
  home: string
  vendor: VendorMode
  credits: Credits
  chat: ChatModel
  defaults: { imageModel: string; videoModel: string }
  /** Still frames from a clip, for the reviewer. Null when ffmpeg is not installed. */
  sampleFrames: ((clipPath: string, durationS: number) => Promise<Media[]>) | null
}

const DEFAULTS: Record<VendorMode, Studio['defaults']> = {
  mock: { imageModel: 'mock/image', videoModel: 'mock/video' },
  openrouter: { imageModel: 'bytedance-seed/seedream-5-0-flash', videoModel: 'google/veo-3.1-lite' },
}

export const DEFAULT_CHAT_MODEL = 'anthropic/claude-haiku-5.5'
export const DEFAULT_JUDGE_MODEL = 'anthropic/claude-sonnet-5.5'

/** The OpenRouter key, from the usual variable or the one this project's cloud environment uses. */
export function apiKeyFromEnv(): string | undefined {
  return process.env['OPENROUTER_API_KEY'] ?? process.env['openrouter_api']
}
export const WELCOME_CREDITS = 1000

export function openStudio(options: StudioOptions = {}): Studio {
  const env = process.env
  const home = resolve(options.home ?? env['STUDIO_HOME'] ?? 'data')
  const apiKey = options.apiKey ?? apiKeyFromEnv()
  const vendor: VendorMode = options.vendor ?? (env['STUDIO_VENDOR'] as VendorMode | undefined) ?? (apiKey ? 'openrouter' : 'mock')

  mkdirSync(home, { recursive: true })
  const store = new Store(join(home, 'studio.db'))
  const assets = new AssetStore(join(home, 'assets'), store)
  const credits = new Credits(store)
  if (store.listLedger(1).length === 0) credits.grant(options.welcomeCredits ?? WELCOME_CREDITS, 'welcome grant')

  const hasFfmpeg = ffmpegAvailable()
  const registry = new Registry().register(
    new MockProvider({
      // With ffmpeg, mock clips are real (plain colored) videos, so an offline film still plays.
      renderVideo: hasFfmpeg
        ? (request, seed) =>
            colorClip(
              seed,
              request.params.kind === 'video' ? request.params.durationS : 4,
              frameSize({ aspectRatio: request.params.aspectRatio, resolution: '480p' }),
            )
        : undefined,
    }),
    MOCK_MODELS,
  )
  if (apiKey) registry.register(new OpenRouterProvider({ apiKey }), OPENROUTER_MODELS)
  // A second vendor only adds models: Kling 4.0 and MAGI-2 can be asked for by id whichever vendor new films use.
  const waveSpeedKey = env['WAVESPEED_API_KEY']
  if (waveSpeedKey) registry.register(new WaveSpeedProvider({ apiKey: waveSpeedKey }), WAVESPEED_MODELS)

  // The planner follows the media vendor unless STUDIO_CHAT says otherwise:
  // STUDIO_VENDOR=mock STUDIO_CHAT=real is a real director over free placeholder media.
  const wantsRealChat = (env['STUDIO_CHAT'] ?? (vendor === 'openrouter' ? 'real' : 'offline')) === 'real'
  const chat: ChatModel =
    options.chat ??
    (wantsRealChat && apiKey
      ? new OpenRouterChat({ apiKey, model: options.chatModel ?? env['STUDIO_CHAT_MODEL'] ?? DEFAULT_CHAT_MODEL })
      : new OfflineChat())

  return {
    home,
    vendor,
    store,
    assets,
    registry,
    credits,
    creations: new Creations({ store, registry, assets, credits, pollMs: vendor === 'mock' ? 100 : 5_000 }),
    assembler: hasFfmpeg ? new FfmpegAssembler() : new MissingAssembler(),
    chat,
    defaults: DEFAULTS[vendor],
    sampleFrames: hasFfmpeg ? sampleFrames : null,
    // Reading and cutting pictures and clips needs ffmpeg too; without it a reel is made unfitted and unchecked.
    ...(hasFfmpeg ? { fitPicture, sizeOf, measureClip } : {}),
  }
}
