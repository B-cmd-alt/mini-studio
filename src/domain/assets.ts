import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { StudioError } from '../util/errors.ts'
import { newId, sha256 } from '../util/ids.ts'
import type { Store } from './store.ts'
import type { Asset, Id, MediaKind } from './types.ts'

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
}

const MIME_BY_EXTENSION: Record<string, string> = Object.fromEntries(
  Object.entries(EXTENSION_BY_MIME).map(([mime, ext]) => [ext, mime]),
)
MIME_BY_EXTENSION['.jpeg'] = 'image/jpeg'

export interface Media {
  bytes: Uint8Array
  mime: string
}

// Files are named by the hash of their content. Saving the same bytes twice
// gives back the same asset, so "is this the same picture" is an id comparison.
export class AssetStore {
  readonly dir: string
  private readonly store: Store

  constructor(dir: string, store: Store) {
    this.dir = dir
    this.store = store
    mkdirSync(dir, { recursive: true })
  }

  save(media: Media, source: Asset['source']): Asset {
    const hash = sha256(media.bytes)
    const existing = this.store.findAssetBySha(hash)
    if (existing) return existing

    const kind: MediaKind = media.mime.startsWith('video/') ? 'video' : 'image'
    const path = `${hash}${EXTENSION_BY_MIME[media.mime] ?? ''}`
    writeFileSync(join(this.dir, path), media.bytes)
    const asset: Asset = {
      id: newId('ast'),
      kind,
      mime: media.mime,
      path,
      sha256: hash,
      bytes: media.bytes.byteLength,
      source,
      createdAt: new Date().toISOString(),
    }
    try {
      this.store.insertAsset(asset)
    } catch (err) {
      // Another process saved the same bytes between the lookup and the insert. Its asset is this one.
      const theirs = this.store.findAssetBySha(hash)
      if (theirs) return theirs
      throw err
    }
    return asset
  }

  /** Adds a file from disk as an upload. */
  importFile(filePath: string): Asset {
    if (!existsSync(filePath)) throw new StudioError('not_found', `No file at ${filePath}`)
    const mime = MIME_BY_EXTENSION[extname(filePath).toLowerCase()]
    if (!mime) throw new StudioError('invalid_params', `Unsupported file type: ${extname(filePath) || filePath}`)
    return this.save({ bytes: readFileSync(filePath), mime }, 'upload')
  }

  read(id: Id): Media {
    const asset = this.store.getAsset(id)
    return { bytes: readFileSync(this.pathOf(asset)), mime: asset.mime }
  }

  pathOf(asset: Asset): string {
    return join(this.dir, asset.path)
  }
}
