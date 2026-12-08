// The data model. Everything else in the project reads or writes these shapes.

export type Id = string

// The lists are the single source: the CLI, the MCP tools and the director's tools all read them.
export const ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4'] as const
export type AspectRatio = (typeof ASPECT_RATIOS)[number]
export const RESOLUTIONS = ['480p', '720p', '1080p'] as const
export type Resolution = (typeof RESOLUTIONS)[number]
export type MediaKind = 'image' | 'video'

/** Pixel size of a frame: the short side comes from the resolution, the long side from the ratio. Both even, as encoders need. */
export function frameSize(frame: { aspectRatio: AspectRatio; resolution: Resolution }): { width: number; height: number } {
  const [w, h] = frame.aspectRatio.split(':').map(Number) as [number, number]
  const short = Number.parseInt(frame.resolution)
  const long = Math.round((short * Math.max(w, h)) / Math.min(w, h) / 2) * 2
  return w >= h ? { width: long, height: short } : { width: short, height: long }
}

// ---- assets ---------------------------------------------------------------

export interface Asset {
  id: Id
  kind: MediaKind
  mime: string
  /** File name inside the assets directory. Named by content hash. */
  path: string
  sha256: string
  bytes: number
  source: 'upload' | 'generated'
  createdAt: string
}

// ---- creations (one generation request) -------------------------------------

export interface ImageParams {
  kind: 'image'
  prompt: string
  aspectRatio: AspectRatio
  referenceAssetIds: Id[]
  /** Leave everything but the subject clear, so the picture can be laid over another one. */
  transparent?: boolean
}

export interface VideoParams {
  kind: 'video'
  prompt: string
  aspectRatio: AspectRatio
  resolution: Resolution
  durationS: number
  audio: boolean
  firstFrameAssetId: Id | null
  /** The image the clip must end on. Only with a first frame. Absent on creations stored before it existed. */
  lastFrameAssetId?: Id | null
  referenceAssetIds: Id[]
}

export type GenerationParams = ImageParams | VideoParams

export type CreationStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'

export interface Creation {
  id: Id
  projectId: Id | null
  modelId: string
  vendor: string
  params: GenerationParams
  status: CreationStatus
  /** Set once the vendor has accepted the job. Null means "not submitted yet". */
  vendorJobId: string | null
  attempts: number
  quotedCredits: number
  /** What the vendor reported for the finished job, in dollars. */
  costUsd: number | null
  assetId: Id | null
  error: string | null
  idempotencyKey: string | null
  createdAt: string
  updatedAt: string
}

// ---- credits ---------------------------------------------------------------

/**
 * grant:   credits added to the account.
 * reserve: held when a creation is accepted (negative).
 * settle:  the creation succeeded; gives back whatever the hold exceeded the real cost by.
 * refund:  the creation failed or was canceled; gives the whole hold back.
 * The balance is the sum of all amounts.
 */
export type LedgerType = 'grant' | 'reserve' | 'settle' | 'refund'

export interface LedgerEntry {
  id: number
  creationId: Id | null
  type: LedgerType
  amount: number
  note: string | null
  createdAt: string
}

// ---- projects (a film being made) -------------------------------------------

export type ProjectMode = 'guide' | 'auto'

export interface Project {
  id: Id
  title: string
  brief: string
  mode: ProjectMode
  style: string
  aspectRatio: AspectRatio
  resolution: Resolution
  audio: boolean
  /** The models this film is made with. Changing one makes the pictures or clips made with the old one stale. */
  imageModel: string
  videoModel: string
  /** The most credits the user has approved spending on this project. */
  budgetCredits: number
  finalAssetId: Id | null
  /** Hash of the clip list the final cut was built from. */
  finalHash: string | null
  createdAt: string
  updatedAt: string
}

export interface Script {
  id: Id
  projectId: Id
  version: number
  text: string
  createdAt: string
}

export interface Character {
  id: Id
  projectId: Id
  name: string
  description: string
  refAssetId: Id | null
  refHash: string | null
}

export interface Location {
  id: Id
  projectId: Id
  name: string
  description: string
  refAssetId: Id | null
  refHash: string | null
}

export interface Shot {
  id: Id
  projectId: Id
  /** 1-based position in the film. */
  idx: number
  locationId: Id
  characterIds: Id[]
  description: string
  camera: string
  dialogue: string
  durationS: number
  keyframeAssetId: Id | null
  /** Hash of the inputs the key picture was made from. A different hash now means it is stale. */
  keyframeHash: string | null
  clipAssetId: Id | null
  clipHash: string | null
}

// ---- memory ----------------------------------------------------------------

export type MemoryScope = 'user' | 'project'

export interface MemoryItem {
  scope: MemoryScope
  /** 'user' for user scope, the project id for project scope. */
  scopeId: string
  key: string
  value: string
  updatedAt: string
}

// ---- traces ----------------------------------------------------------------

export type RunStatus = 'running' | 'waiting' | 'done' | 'failed'

export interface Run {
  id: Id
  projectId: Id | null
  kind: string
  status: RunStatus
  createdAt: string
  updatedAt: string
}

export type EventType = 'llm' | 'tool' | 'agent' | 'creation' | 'step'

export interface TraceEvent {
  id: Id
  runId: Id
  parentId: Id | null
  type: EventType
  name: string
  input: unknown
  output: unknown
  error: string | null
  inputTokens: number
  outputTokens: number
  costUsd: number
  startedAt: string
  endedAt: string | null
}
