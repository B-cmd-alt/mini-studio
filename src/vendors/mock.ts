import type { Media } from '../domain/assets.ts'
import { frameSize } from '../domain/types.ts'
import { hashOf } from '../util/ids.ts'
import type { Provider, VendorRequest, VendorResult } from './types.ts'

export interface MockOptions {
  /** How many polls a video job stays `running` before it finishes. */
  pollsUntilDone?: number
  /** Makes a real, playable clip. Without it the "video" is a small text file. */
  renderVideo?: (request: VendorRequest, seed: string) => Promise<Media>
}

interface Job {
  request: VendorRequest
  pollsLeft: number
}

/**
 * A vendor that costs nothing and always gives the same output for the same
 * input. Tests script its failures with `failNext`.
 */
export class MockProvider implements Provider {
  readonly name = 'mock'
  /** Every request received, in order. Tests assert on this. */
  readonly submitted: VendorRequest[] = []

  private readonly options: MockOptions
  private readonly jobs = new Map<string, Job>()
  private readonly failures: VendorResult[] = []
  private counter = 0

  constructor(options: MockOptions = {}) {
    this.options = options
  }

  /** The next `times` submits return this failure instead of doing the work. */
  failNext(times: number, failure: { error: string; retryable: boolean }): void {
    for (let i = 0; i < times; i++) this.failures.push({ state: 'failed', ...failure })
  }

  async submit(request: VendorRequest): Promise<VendorResult> {
    this.submitted.push(request)
    const failure = this.failures.shift()
    if (failure) return failure

    if (request.params.kind === 'image') {
      return { state: 'succeeded', output: placeholderImage(request), costUsd: null }
    }
    const jobId = `mock-job-${++this.counter}`
    this.jobs.set(jobId, { request, pollsLeft: this.options.pollsUntilDone ?? 1 })
    return { state: 'running', jobId }
  }

  async poll(jobId: string): Promise<VendorResult> {
    const job = this.jobs.get(jobId)
    if (!job) return { state: 'failed', error: `Job ${jobId} is not known to the vendor`, retryable: true }
    if (job.pollsLeft > 0) {
      job.pollsLeft--
      return { state: 'running', jobId }
    }
    this.jobs.delete(jobId)
    const seed = seedOf(job.request)
    const output = this.options.renderVideo
      ? await this.options.renderVideo(job.request, seed)
      : { bytes: new TextEncoder().encode(`mock video ${seed}`), mime: 'video/mp4' }
    return { state: 'succeeded', output, costUsd: null }
  }
}

function seedOf(request: VendorRequest): string {
  const hash = (media: Media | null) => (media ? hashOf(Buffer.from(media.bytes).toString('base64')) : null)
  return hashOf({
    model: request.model.id,
    params: request.params,
    references: request.references.map(hash),
    firstFrame: hash(request.firstFrame),
    // Left out when absent, so clips made before last frames existed keep their seed.
    ...(request.lastFrame ? { lastFrame: hash(request.lastFrame) } : {}),
  })
}

/** An SVG card that shows the prompt, so a mock storyboard is still readable. */
function placeholderImage(request: VendorRequest): Media {
  const seed = seedOf(request)
  const hue = parseInt(seed.slice(0, 4), 16) % 360
  const { width, height } = frameSize({ aspectRatio: request.params.aspectRatio, resolution: '480p' })
  const lines = wrap(request.params.prompt, 46).slice(0, 9)
  const text = lines
    .map((line, i) => `<text x="24" y="${56 + i * 24}" font-family="sans-serif" font-size="16" fill="#fff">${escapeXml(line)}</text>`)
    .join('')
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<rect width="100%" height="100%" fill="hsl(${hue} 45% 32%)"/>` +
    `<text x="24" y="28" font-family="monospace" font-size="12" fill="#ffffffaa">mock ${seed}</text>${text}</svg>`
  return { bytes: new TextEncoder().encode(svg), mime: 'image/svg+xml' }
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of text.split(/\s+/)) {
    if (line && line.length + word.length + 1 > width) {
      lines.push(line)
      line = word
    } else {
      line = line ? `${line} ${word}` : word
    }
  }
  if (line) lines.push(line)
  return lines
}

function escapeXml(text: string): string {
  return text.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`)
}
