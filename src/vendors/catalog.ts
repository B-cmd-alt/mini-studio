import { frameSize } from '../domain/types.ts'
import type { Resolution } from '../domain/types.ts'
import type { Model, VideoModel } from './types.ts'

// Prices and limits read from OpenRouter's model lists (/images/models, /videos/models) on 2026-12-07.
// `studio model list` prints this table; `studio model drift` compares the video part with the live list.

const SECONDS_4_TO_30: readonly number[] = Array.from({ length: 27 }, (_, i) => i + 4)

/**
 * Seedance is billed by output tokens: width x height x frames / 1024, at 24 frames a second
 * plus one. This turns the token price into dollars per second for the 16:9 frame. The 3% on
 * top covers the extra frame and the shapes that have slightly more pixels than 16:9, so the
 * hold is not smaller than the bill (a 5 second 3:4 clip at 720p: quoted 120, charged 118).
 */
function tokenPriced(usdPerToken: Partial<Record<Resolution, number>>): VideoModel['usdPerSecond'] {
  return Object.fromEntries(
    Object.entries(usdPerToken).map(([resolution, usd]) => {
      const { width, height } = frameSize({ aspectRatio: '16:9', resolution: resolution as Resolution })
      return [resolution, { silent: Math.ceil(((width * height * 24) / 1024) * usd * 1.03 * 1000) / 1000 }]
    }),
  )
}

export const OPENROUTER_MODELS: readonly Model[] = [
  {
    kind: 'image',
    id: 'bytedance-seed/seedream-5-0-flash',
    vendor: 'openrouter',
    name: 'Seedream 5.0 Flash',
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxReferences: 14,
    usdPerImage: 0.018,
    // It keeps a background clear only when a reference picture already has one, so it cannot be
    // asked for a figure on a clear background from words. Figures are drawn on paper instead and
    // the paper is taken out (workflows/compose.ts).
    transparent: false,
  },
  {
    kind: 'image',
    id: 'google/gemini-3.1-flash-lite-image',
    vendor: 'openrouter',
    name: 'Gemini 3.1 Flash Lite Image',
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxReferences: 14,
    usdPerImage: 0.034,
    transparent: false,
  },
  {
    kind: 'video',
    id: 'google/veo-3.1-lite',
    vendor: 'openrouter',
    name: 'Veo 3.1 Lite',
    aspectRatios: ['16:9', '9:16'],
    maxReferences: 0,
    durations: [4, 6, 8],
    firstFrame: true,
    lastFrame: true,
    audio: true,
    usdPerSecond: {
      '720p': { silent: 0.03, withAudio: 0.05 },
      '1080p': { silent: 0.05, withAudio: 0.08 },
    },
  },
  {
    kind: 'video',
    id: 'google/veo-3.1-fast',
    vendor: 'openrouter',
    name: 'Veo 3.1 Fast',
    aspectRatios: ['16:9', '9:16'],
    maxReferences: 0,
    durations: [4, 6, 8],
    firstFrame: true,
    lastFrame: true,
    audio: true,
    usdPerSecond: {
      '720p': { silent: 0.08, withAudio: 0.1 },
      '1080p': { silent: 0.1, withAudio: 0.12 },
    },
  },
  {
    kind: 'video',
    id: 'google/veo-3.1',
    vendor: 'openrouter',
    name: 'Veo 3.1',
    aspectRatios: ['16:9', '9:16'],
    maxReferences: 0,
    durations: [4, 6, 8],
    firstFrame: true,
    lastFrame: true,
    audio: true,
    usdPerSecond: {
      '720p': { silent: 0.2, withAudio: 0.4 },
      '1080p': { silent: 0.2, withAudio: 0.4 },
    },
  },
  {
    kind: 'video',
    id: 'bytedance/seedance-2.5',
    vendor: 'openrouter',
    name: 'Seedance 2.5',
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxReferences: 0,
    durations: SECONDS_4_TO_30,
    firstFrame: true,
    lastFrame: true,
    audio: true,
    usdPerSecond: tokenPriced({ '480p': 0.0000107, '720p': 0.0000107, '1080p': 0.0000117 }),
  },
  {
    kind: 'video',
    id: 'bytedance/seedance-2.0-mini',
    vendor: 'openrouter',
    name: 'Seedance 2.0 Mini',
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxReferences: 0,
    durations: SECONDS_4_TO_30.filter((s) => s <= 15),
    firstFrame: true,
    lastFrame: true,
    audio: true,
    usdPerSecond: tokenPriced({ '480p': 0.0000035, '720p': 0.0000035 }),
  },
  {
    kind: 'video',
    id: 'alibaba/wan-3.0',
    vendor: 'openrouter',
    name: 'Wan 3.0',
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxReferences: 0,
    durations: [2, 3, ...SECONDS_4_TO_30],
    firstFrame: true,
    lastFrame: true,
    audio: true,
    usdPerSecond: {
      '480p': { silent: 0.05 },
      '720p': { silent: 0.1 },
      '1080p': { silent: 0.2 },
    },
  },
  {
    kind: 'video',
    id: 'x-ai/grok-imagine-video-1.5',
    vendor: 'openrouter',
    name: 'Grok Imagine Video 1.5',
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxReferences: 0,
    durations: [1, 2, 3, ...SECONDS_4_TO_30.filter((s) => s <= 15)],
    firstFrame: true,
    lastFrame: true,
    audio: true,
    usdPerSecond: {
      '480p': { silent: 0.08 },
      '720p': { silent: 0.14 },
      '1080p': { silent: 0.25 },
    },
  },
]

// Read from WaveSpeedAI's model pages on 2026-12-07. Neither model is served by OpenRouter.
// The vendor does not report what a job cost, so these prices are what is charged.
export const WAVESPEED_MODELS: readonly Model[] = [
  {
    kind: 'video',
    id: 'kwaivgi/kling-v4.0',
    vendor: 'wavespeed',
    name: 'Kling 4.0',
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    followsFirstFrame: ['4:3', '3:4'],
    maxReferences: 0,
    durations: [3, ...SECONDS_4_TO_30],
    firstFrame: true,
    lastFrame: true,
    // Sound is always made with the picture and there is no switch for it: a "silent" clip still has sound.
    audio: true,
    usdPerSecond: {
      '720p': { silent: 0.157 },
      '1080p': { silent: 0.235 },
    },
  },
  {
    kind: 'video',
    id: 'sand-ai/magi-2',
    vendor: 'wavespeed',
    name: 'MAGI-2',
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxReferences: 0,
    durations: SECONDS_4_TO_30,
    firstFrame: true,
    lastFrame: true,
    audio: true,
    usdPerSecond: {
      '1080p': { silent: 0.08 },
    },
  },
]

// Free stand-ins with the same shape as the real ones. Tests and offline runs use these.
export const MOCK_MODELS: readonly Model[] = [
  {
    kind: 'image',
    id: 'mock/image',
    vendor: 'mock',
    name: 'Mock Image',
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxReferences: 8,
    usdPerImage: 0.02,
    transparent: true,
  },
  {
    kind: 'video',
    id: 'mock/video',
    vendor: 'mock',
    name: 'Mock Video',
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxReferences: 0,
    durations: [4, 6, 8],
    firstFrame: true,
    lastFrame: true,
    audio: true,
    usdPerSecond: {
      '720p': { silent: 0.03, withAudio: 0.05 },
      '1080p': { silent: 0.05, withAudio: 0.08 },
    },
  },
]
