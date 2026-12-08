import type { Media } from '../domain/assets.ts'
import { errorMessage } from '../util/errors.ts'
import { sha256 } from '../util/ids.ts'
import { requestJson, TransientError, vendorMessage } from './http.ts'
import type { Fetch, HttpResult } from './http.ts'
import type { Provider, VendorRequest, VendorResult } from './types.ts'

export interface WaveSpeedOptions {
  apiKey: string
  baseUrl?: string
  fetch?: Fetch
  /** The vendor asks for at least two seconds between questions about one job. Asked sooner, `poll` answers "running" itself. */
  minPollMs?: number
}

/** Every answer is wrapped the same way: the HTTP status again as `code`, and the payload in `data`. */
interface Envelope<T> {
  code?: number
  message?: string
  data?: T
}

interface Prediction {
  id?: string
  status?: string
  outputs?: unknown[]
  error?: string
}

interface UploadTicket {
  download_url?: string
  upload?: { method?: string; url?: string; headers?: Record<string, string> }
}

// Which of the optional fields each model's request has. The catalog says what a model can do;
// this is only how to word the request. A field a model does not list is left out, not sent empty.
const FIELDS: Record<string, { resolution: boolean; generateAudio: boolean }> = {
  'kwaivgi/kling-v4.0': { resolution: true, generateAudio: false },
  'sand-ai/magi-2': { resolution: false, generateAudio: true },
}

const EXTENSION: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }
const ENDED_BADLY = ['failed', 'cancelled', 'timeout', 'deleted']
// The vendor keeps an uploaded file for seven days. A day is plenty for one film and far from the edge.
const UPLOAD_GOOD_FOR_MS = 24 * 60 * 60 * 1000

/** Errors come in the same envelope, with the reason in `message`. */
function said(result: HttpResult): string {
  const message = (result.body as Envelope<unknown> | null)?.message
  return typeof message === 'string' && message ? `${result.status}: ${message}` : vendorMessage(result)
}

/**
 * Video through WaveSpeedAI, which serves Kling 4.0 and MAGI-2. It differs from OpenRouter in
 * three ways: a model is two endpoints (with a first picture, and without), pictures are passed
 * as URLs so each one is uploaded first, and the finished job does not say what it cost.
 */
export class WaveSpeedProvider implements Provider {
  readonly name = 'wavespeed'
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly fetchImpl: Fetch
  private readonly minPollMs: number
  /** Pictures already uploaded by this process, by content hash. A reel uses each photograph in up to three clips. */
  private readonly uploaded = new Map<string, { url: string; at: number }>()
  private readonly lastAsked = new Map<string, number>()

  constructor(options: WaveSpeedOptions) {
    this.apiKey = options.apiKey
    this.baseUrl = options.baseUrl ?? 'https://api.wavespeed.ai/api/v3'
    this.fetchImpl = options.fetch ?? fetch
    this.minPollMs = options.minPollMs ?? 2_000
  }

  async submit(request: VendorRequest): Promise<VendorResult> {
    const { model, params } = request
    const fields = FIELDS[model.id]
    if (model.kind !== 'video' || params.kind !== 'video' || !fields) {
      return { state: 'failed', error: `${model.id} is not a video model this vendor serves`, retryable: false }
    }
    // An upload that does not get through throws, and the whole submit is tried again: nothing is billed yet.
    const image = request.firstFrame ? await this.upload(request.firstFrame) : undefined
    const lastImage = request.lastFrame ? await this.upload(request.lastFrame) : undefined

    // The vendor asks that a submit be sent once: when no answer comes, or a 5xx, a billed task may exist.
    // Only a 429 says plainly that the request was not taken, and that one is tried again.
    let result: HttpResult
    try {
      result = await requestJson(this.fetchImpl, `${this.baseUrl}/${model.id}/${image ? 'image-to-video' : 'text-to-video'}`, {
        method: 'POST',
        apiKey: this.apiKey,
        body: {
          prompt: params.prompt,
          image,
          last_image: lastImage,
          duration: params.durationS,
          // A shape the model only makes by following its first picture has no name to send.
          aspect_ratio: model.followsFirstFrame?.includes(params.aspectRatio) ? undefined : params.aspectRatio,
          resolution: fields.resolution ? params.resolution : undefined,
          generate_audio: fields.generateAudio ? params.audio : undefined,
        },
      })
    } catch (err) {
      if (err instanceof TransientError && err.status === 429) throw err
      return { state: 'failed', error: `${errorMessage(err)}. Not sent again: the vendor may have started the job.`, retryable: false }
    }
    if (!result.ok) return { state: 'failed', error: said(result), retryable: false }
    const job = (result.body as Envelope<Prediction>).data
    if (!job?.id) return { state: 'failed', error: 'The vendor accepted the job but returned no id', retryable: false }
    return { state: 'running', jobId: job.id }
  }

  async poll(jobId: string): Promise<VendorResult> {
    const now = Date.now()
    if (now - (this.lastAsked.get(jobId) ?? -Infinity) < this.minPollMs) return { state: 'running', jobId }
    this.lastAsked.set(jobId, now)

    const result = await requestJson(this.fetchImpl, `${this.baseUrl}/predictions/${jobId}/result`, {
      method: 'GET',
      apiKey: this.apiKey,
      timeoutMs: 60_000,
    })
    if (result.status >= 500) throw new TransientError(`Polling ${jobId} failed with ${result.status}`)
    if (!result.ok) return this.over(jobId, { state: 'failed', error: said(result), retryable: false })

    const job = (result.body as Envelope<Prediction>).data
    if (job?.status === 'completed') {
      const url = job.outputs?.[0]
      if (typeof url !== 'string') return this.over(jobId, { state: 'failed', error: 'The job finished without an output', retryable: false })
      // The vendor does not report a cost, so the creation is charged what it was quoted.
      return this.over(jobId, { state: 'succeeded', output: await this.download(url), costUsd: null })
    }
    if (job?.status && ENDED_BADLY.includes(job.status)) {
      return this.over(jobId, { state: 'failed', error: job.error || `The job ended as ${job.status}`, retryable: false })
    }
    return { state: 'running', jobId }
  }

  private over(jobId: string, result: VendorResult): VendorResult {
    this.lastAsked.delete(jobId)
    return result
  }

  /** Puts a picture where the vendor can read it and returns its URL. Two calls: ask for a place, then send the bytes there. */
  private async upload(media: Media): Promise<string> {
    const hash = sha256(media.bytes)
    const known = this.uploaded.get(hash)
    if (known && Date.now() - known.at < UPLOAD_GOOD_FOR_MS) return known.url

    const ticket = await requestJson(this.fetchImpl, `${this.baseUrl}/media/uploads`, {
      method: 'POST',
      apiKey: this.apiKey,
      body: { filename: `${hash.slice(0, 16)}.${EXTENSION[media.mime] ?? 'png'}`, size: media.bytes.byteLength, content_type: media.mime },
      timeoutMs: 60_000,
    })
    const place = (ticket.body as Envelope<UploadTicket>).data
    if (!ticket.ok || !place?.download_url || !place.upload?.url) {
      throw new TransientError(`The vendor gave no place to upload a picture: ${said(ticket)}`)
    }
    try {
      // The place is a signed address on a storage host: the key is not sent to it.
      const response = await this.fetchImpl(place.upload.url, {
        method: place.upload.method ?? 'PUT',
        headers: place.upload.headers,
        body: media.bytes,
        signal: AbortSignal.timeout(180_000),
      })
      if (!response.ok) throw new Error(`status ${response.status}`)
    } catch (err) {
      throw new TransientError(`Uploading a picture failed: ${errorMessage(err)}`)
    }
    this.uploaded.set(hash, { url: place.download_url, at: Date.now() })
    return place.download_url
  }

  private async download(url: string): Promise<Media> {
    try {
      const response = await this.fetchImpl(url, { signal: AbortSignal.timeout(180_000) })
      if (!response.ok) throw new Error(`status ${response.status}`)
      const mime = response.headers.get('content-type')?.split(';')[0] ?? 'video/mp4'
      return { bytes: new Uint8Array(await response.arrayBuffer()), mime: mime.startsWith('video/') ? mime : 'video/mp4' }
    } catch (err) {
      // The job is done and paid for; only the download failed. The next poll tries again.
      throw new TransientError(`Downloading the finished video failed: ${errorMessage(err)}`)
    }
  }
}
