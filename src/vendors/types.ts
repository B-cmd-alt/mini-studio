import type { Media } from '../domain/assets.ts'
import type { AspectRatio, GenerationParams, Resolution } from '../domain/types.ts'

// ---- models -----------------------------------------------------------------
// A model entry says what the model can do and what it costs. Validation and
// quoting read this; nothing else in the code knows one model from another.

interface ModelBase {
  /** The id callers use, e.g. "google/veo-3.1-lite". */
  id: string
  /** Name of the provider that serves it. */
  vendor: string
  name: string
  aspectRatios: readonly AspectRatio[]
  maxReferences: number
}

export interface ImageModel extends ModelBase {
  kind: 'image'
  usdPerImage: number
  /** Can it leave the background clear instead of painting one. */
  transparent: boolean
}

export interface VideoModel extends ModelBase {
  kind: 'video'
  durations: readonly number[]
  firstFrame: boolean
  /** Can it be given the image to end on as well. */
  lastFrame: boolean
  /**
   * Shapes from `aspectRatios` it has no setting for and only makes by following its first picture.
   * A request for one needs a first frame, and that picture has to have the shape already.
   */
  followsFirstFrame?: readonly AspectRatio[]
  audio: boolean
  /**
   * Dollars per second of output, by resolution. `withAudio` is absent when audio does not change the price.
   * For a model the vendor bills by output tokens this is the price of its largest frame, so the hold
   * covers every aspect ratio; what is charged in the end is the cost the vendor reports.
   */
  usdPerSecond: Partial<Record<Resolution, { silent: number; withAudio?: number }>>
}

export type Model = ImageModel | VideoModel

// ---- providers --------------------------------------------------------------

/** A request with every asset id already turned into bytes. */
export interface VendorRequest {
  model: Model
  params: GenerationParams
  references: Media[]
  firstFrame: Media | null
  lastFrame: Media | null
}

/**
 * What a provider says about a job. Image APIs answer in one call, so `submit`
 * may return `succeeded` straight away; video APIs return `running` and are polled.
 */
export type VendorResult =
  | { state: 'running'; jobId: string }
  | { state: 'succeeded'; output: Media; costUsd: number | null }
  | { state: 'failed'; error: string; retryable: boolean }

/**
 * One implementation per vendor API. A provider throws only when it could not
 * reach the vendor at all (network, 429). A job the vendor rejected or lost is
 * a `failed` result, not a throw.
 */
export interface Provider {
  readonly name: string
  submit(request: VendorRequest): Promise<VendorResult>
  poll(jobId: string): Promise<VendorResult>
}
