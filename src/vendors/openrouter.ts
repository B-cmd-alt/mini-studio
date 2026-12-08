import type { Media } from '../domain/assets.ts'
import { errorMessage } from '../util/errors.ts'
import { dataUrl, requestJson, TransientError, vendorMessage } from './http.ts'
import type { Fetch } from './http.ts'
import type { Provider, VendorRequest, VendorResult } from './types.ts'

export interface OpenRouterOptions {
  apiKey: string
  baseUrl?: string
  fetch?: Fetch
}

interface ImageResponse {
  data?: { b64_json?: string; media_type?: string }[]
  usage?: { cost?: number }
}

interface VideoJob {
  id?: string
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled' | 'expired'
  unsigned_urls?: string[]
  error?: string
  usage?: { cost?: number | null }
}

/**
 * Images and video through OpenRouter. Images come back in the same call.
 * Video is a job: submit, then poll until it is done, then download the file.
 */
export class OpenRouterProvider implements Provider {
  readonly name = 'openrouter'
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly fetchImpl: Fetch

  constructor(options: OpenRouterOptions) {
    this.apiKey = options.apiKey
    this.baseUrl = options.baseUrl ?? 'https://openrouter.ai/api/v1'
    this.fetchImpl = options.fetch ?? fetch
  }

  submit(request: VendorRequest): Promise<VendorResult> {
    return request.params.kind === 'image' ? this.submitImage(request) : this.submitVideo(request)
  }

  private async submitImage(request: VendorRequest): Promise<VendorResult> {
    const clear = request.params.kind === 'image' && request.params.transparent === true
    const result = await requestJson(this.fetchImpl, `${this.baseUrl}/images`, {
      method: 'POST',
      apiKey: this.apiKey,
      body: {
        model: request.model.id,
        prompt: request.params.prompt,
        aspect_ratio: request.params.aspectRatio,
        input_references: request.references.map(imageInput),
        // A clear background only survives in a format that can hold one.
        background: clear ? 'transparent' : undefined,
        output_format: clear ? 'png' : undefined,
      },
    })
    // A failed image is not billed, so a server-side failure is safe to retry.
    if (!result.ok) return { state: 'failed', error: vendorMessage(result), retryable: result.status >= 500 }

    const body = result.body as ImageResponse
    const image = body.data?.[0]
    if (!image?.b64_json) return { state: 'failed', error: 'The vendor returned no image', retryable: true }
    return {
      state: 'succeeded',
      output: { bytes: Buffer.from(image.b64_json, 'base64'), mime: image.media_type ?? 'image/png' },
      costUsd: body.usage?.cost ?? null,
    }
  }

  private async submitVideo(request: VendorRequest): Promise<VendorResult> {
    if (request.params.kind !== 'video') throw new Error('submitVideo needs video params')
    const result = await requestJson(this.fetchImpl, `${this.baseUrl}/videos`, {
      method: 'POST',
      apiKey: this.apiKey,
      body: {
        model: request.model.id,
        prompt: request.params.prompt,
        duration: request.params.durationS,
        resolution: request.params.resolution,
        aspect_ratio: request.params.aspectRatio,
        generate_audio: request.params.audio,
        frame_images: frameImages(request),
      },
    })
    // A 5xx on submit does not say whether the job was created. Sending it
    // again could pay twice, so it is reported as final and left to a person.
    if (!result.ok) return { state: 'failed', error: vendorMessage(result), retryable: false }

    const job = result.body as VideoJob
    if (!job.id) return { state: 'failed', error: 'The vendor accepted the job but returned no id', retryable: false }
    return { state: 'running', jobId: job.id }
  }

  async poll(jobId: string): Promise<VendorResult> {
    const result = await requestJson(this.fetchImpl, `${this.baseUrl}/videos/${jobId}`, {
      method: 'GET',
      apiKey: this.apiKey,
      timeoutMs: 60_000,
    })
    if (result.status >= 500) throw new TransientError(`Polling ${jobId} failed with ${result.status}`)
    if (!result.ok) return { state: 'failed', error: vendorMessage(result), retryable: false }

    const job = result.body as VideoJob
    switch (job.status) {
      case 'pending':
      case 'in_progress':
        return { state: 'running', jobId }
      case 'completed': {
        const url = job.unsigned_urls?.[0]
        if (!url) return { state: 'failed', error: 'The job finished without an output', retryable: false }
        return { state: 'succeeded', output: await this.download(url), costUsd: job.usage?.cost ?? null }
      }
      default:
        return { state: 'failed', error: job.error ?? `The job ended as ${job.status ?? 'unknown'}`, retryable: false }
    }
  }

  private async download(url: string): Promise<Media> {
    try {
      const response = await this.fetchImpl(url, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(180_000),
      })
      if (!response.ok) throw new Error(`status ${response.status}`)
      const mime = response.headers.get('content-type')?.split(';')[0] ?? 'video/mp4'
      return { bytes: new Uint8Array(await response.arrayBuffer()), mime }
    } catch (err) {
      // The job is done and paid for; only the download failed. The next poll tries again.
      throw new TransientError(`Downloading the finished video failed: ${errorMessage(err)}`)
    }
  }
}

/** The images a clip starts from and ends on. Left out entirely for a clip made from the prompt alone. */
function frameImages(request: VendorRequest): unknown[] | undefined {
  const frames = [
    request.firstFrame && { ...imageInput(request.firstFrame), frame_type: 'first_frame' },
    request.lastFrame && { ...imageInput(request.lastFrame), frame_type: 'last_frame' },
  ].filter(Boolean)
  return frames.length > 0 ? frames : undefined
}

function imageInput(media: Media): { type: 'image_url'; image_url: { url: string } } {
  return { type: 'image_url', image_url: { url: dataUrl(media) } }
}
