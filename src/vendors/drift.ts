import { StudioError } from '../util/errors.ts'
import { requestJson, vendorMessage } from './http.ts'
import type { Fetch } from './http.ts'
import type { Model } from './types.ts'

// The catalog is written by hand, and vendors change what their models can do.
// This reads the vendor's own list and says where the catalog no longer agrees
// with it: a model that is gone, a capability the catalog claims and the vendor
// does not offer, or one the vendor offers and the catalog leaves unused.

interface LiveVideoModel {
  id: string
  supported_frame_images?: string[] | null
  supported_aspect_ratios?: string[] | null
  supported_durations?: number[] | null
  supported_resolutions?: string[] | null
}

export interface Drift {
  /** One line per disagreement, starting with the model id. */
  differences: string[]
  /** Video models the vendor serves that the catalog does not list. */
  unlisted: string[]
}

export async function videoCatalogDrift(
  catalog: readonly Model[],
  options: { apiKey: string; baseUrl?: string; fetch?: Fetch },
): Promise<Drift> {
  const url = `${options.baseUrl ?? 'https://openrouter.ai/api/v1'}/videos/models`
  const result = await requestJson(options.fetch ?? fetch, url, { method: 'GET', apiKey: options.apiKey, timeoutMs: 30_000 })
  if (!result.ok) throw new StudioError('vendor_error', `Could not read the vendor's model list: ${vendorMessage(result)}`)
  const live = new Map(((result.body as { data?: LiveVideoModel[] }).data ?? []).map((model) => [model.id, model]))

  const differences: string[] = []
  const listed = catalog.filter((model) => model.kind === 'video')
  for (const model of listed) {
    const theirs = live.get(model.id)
    if (!theirs) {
      differences.push(`${model.id}: the vendor no longer lists it`)
      continue
    }
    const frames = theirs.supported_frame_images ?? []
    const said = (ours: boolean, name: string, what: string) => {
      const offered = frames.includes(name)
      if (ours && !offered) differences.push(`${model.id}: the catalog says it takes ${what} and the vendor does not offer it`)
      if (!ours && offered) differences.push(`${model.id}: the vendor offers ${what} and the catalog does not use it`)
    }
    said(model.firstFrame, 'first_frame', 'a first frame')
    said(model.lastFrame, 'last_frame', 'a last frame')
    const missing = (ours: readonly (string | number)[], offered: readonly (string | number)[] | null | undefined, what: string) => {
      const gone = offered ? ours.filter((value) => !offered.includes(value)) : []
      if (gone.length > 0) differences.push(`${model.id}: the vendor does not offer ${what} ${gone.join(', ')}`)
    }
    missing(model.aspectRatios, theirs.supported_aspect_ratios, 'aspect ratio')
    missing(model.durations, theirs.supported_durations, 'duration')
    missing(Object.keys(model.usdPerSecond), theirs.supported_resolutions, 'resolution')
  }
  const ours = new Set(listed.map((model) => model.id))
  return { differences, unlisted: [...live.keys()].filter((id) => !ours.has(id)).sort() }
}
