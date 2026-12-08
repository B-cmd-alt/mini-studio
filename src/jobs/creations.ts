import type { AssetStore } from '../domain/assets.ts'
import type { Store } from '../domain/store.ts'
import type { Creation, GenerationParams, Id } from '../domain/types.ts'
import { realSleep } from '../util/async.ts'
import type { Sleep } from '../util/async.ts'
import { errorMessage, StudioError } from '../util/errors.ts'
import { newId } from '../util/ids.ts'
import type { Registry } from '../vendors/registry.ts'
import type { Model, VendorRequest, VendorResult } from '../vendors/types.ts'
import { quoteCredits, quoteUsd, usdToCredits } from './credits.ts'
import type { Credits } from './credits.ts'
import { assertTransition, isFinal } from './status.ts'

export const MAX_ATTEMPTS = 3

export interface CreateInput {
  modelId: string
  params: GenerationParams
  projectId?: Id | null
  /** Asking twice with the same key gives back the first creation instead of making a second. */
  idempotencyKey?: string
}

export interface Quote {
  modelId: string
  credits: number
  usd: number
}

export interface WaitOptions {
  timeoutMs?: number
  pollMs?: number
}

export interface CreationsDeps {
  store: Store
  registry: Registry
  assets: AssetStore
  credits: Credits
  sleep?: Sleep
  /** How long `wait` pauses between polls unless the caller says otherwise. */
  pollMs?: number
}

/** Everything a request must satisfy before it costs anything. Returns the problems, empty when valid. */
export function validateParams(model: Model, params: GenerationParams): string[] {
  if (model.kind !== params.kind) return [`it makes ${model.kind}s, not ${params.kind}s`]
  const problems: string[] = []
  if (!params.prompt.trim()) problems.push('the prompt is empty')
  if (!model.aspectRatios.includes(params.aspectRatio)) {
    problems.push(`aspect ratio ${params.aspectRatio} is not supported (use ${model.aspectRatios.join(', ')})`)
  }
  if (params.referenceAssetIds.length > model.maxReferences) {
    problems.push(`${params.referenceAssetIds.length} reference images given, at most ${model.maxReferences} allowed`)
  }
  if (model.kind === 'image' && params.kind === 'image' && params.transparent && !model.transparent) {
    problems.push('it cannot leave the background clear')
  }
  if (model.kind === 'video' && params.kind === 'video') {
    if (!model.durations.includes(params.durationS)) {
      problems.push(`duration ${params.durationS}s is not supported (use ${model.durations.join(', ')})`)
    }
    const resolutions = Object.keys(model.usdPerSecond)
    if (!resolutions.includes(params.resolution)) {
      problems.push(`resolution ${params.resolution} is not supported (use ${resolutions.join(', ')})`)
    }
    if (params.audio && !model.audio) problems.push('it cannot generate audio')
    if (params.firstFrameAssetId && !model.firstFrame) problems.push('it cannot start from an image')
    if (params.lastFrameAssetId && !model.lastFrame) problems.push('it cannot end on an image')
    if (params.lastFrameAssetId && !params.firstFrameAssetId) problems.push('an image to end on needs an image to start from')
    if (model.followsFirstFrame?.includes(params.aspectRatio) && !params.firstFrameAssetId) {
      problems.push(`aspect ratio ${params.aspectRatio} is only made from an image of that shape to start from`)
    }
  }
  return problems
}

/**
 * The life of one generation request:
 *
 *   create   validate, quote, hold credits                  -> queued
 *   advance  submit to the vendor, or poll a submitted job  -> running -> succeeded | failed
 *   wait     advance until it is final
 *
 * State is in the database after every step, so a process that dies can pick
 * its open creations back up with `recover`.
 */
export class Creations {
  private readonly store: Store
  private readonly registry: Registry
  private readonly assets: AssetStore
  private readonly credits: Credits
  private readonly sleep: Sleep
  private readonly pollMs: number

  constructor(deps: CreationsDeps) {
    this.store = deps.store
    this.registry = deps.registry
    this.assets = deps.assets
    this.credits = deps.credits
    this.sleep = deps.sleep ?? realSleep
    this.pollMs = deps.pollMs ?? 5_000
  }

  quote(modelId: string, params: GenerationParams): Quote {
    const model = this.registry.model(modelId)
    this.assertValid(model, params)
    return { modelId, credits: quoteCredits(model, params), usd: quoteUsd(model, params) }
  }

  create(input: CreateInput): Creation {
    const model = this.registry.model(input.modelId)
    this.assertValid(model, input.params)
    for (const assetId of inputAssetIds(input.params)) this.store.getAsset(assetId)
    const credits = quoteCredits(model, input.params)
    const projectId = input.projectId ?? null

    return this.store.tx(() => {
      if (input.idempotencyKey) {
        const earlier = this.store.findCreationByKey(input.idempotencyKey)
        if (earlier && earlier.status !== 'failed' && earlier.status !== 'canceled') return earlier
        // A failed or canceled creation gives up its key so the work can be asked for again.
        if (earlier) this.store.updateCreation(earlier.id, { idempotencyKey: null })
      }
      if (projectId) this.assertWithinBudget(projectId, credits)

      const at = new Date().toISOString()
      const creation: Creation = {
        id: newId('crt'),
        projectId,
        modelId: model.id,
        vendor: model.vendor,
        params: input.params,
        status: 'queued',
        vendorJobId: null,
        attempts: 0,
        quotedCredits: credits,
        costUsd: null,
        assetId: null,
        error: null,
        idempotencyKey: input.idempotencyKey ?? null,
        createdAt: at,
        updatedAt: at,
      }
      this.store.insertCreation(creation)
      this.credits.reserve(creation.id, credits)
      return creation
    })
  }

  /** Moves a creation one step forward. Safe to call at any time, any number of times. */
  async advance(id: Id): Promise<Creation> {
    let creation = this.store.getCreation(id)
    if (isFinal(creation.status)) return creation
    const model = this.registry.model(creation.modelId)
    const provider = this.registry.providerFor(model)

    let result: VendorResult
    try {
      if (creation.vendorJobId) {
        result = await provider.poll(creation.vendorJobId)
      } else {
        // The attempt is written down before the call, so a crash in the middle
        // of it still counts against MAX_ATTEMPTS.
        creation = this.startAttempt(creation)
        result = await provider.submit(this.resolve(model, creation.params))
      }
    } catch (err) {
      return this.vendorUnreachable(creation, err)
    }

    switch (result.state) {
      case 'running':
        return this.store.updateCreation(id, { vendorJobId: result.jobId })
      case 'succeeded':
        return this.succeed(creation, result)
      case 'failed':
        if (result.retryable && creation.attempts < MAX_ATTEMPTS) {
          // Clearing the job id makes the next advance submit again.
          return this.store.updateCreation(id, { vendorJobId: null, error: result.error })
        }
        return this.fail(creation, result.error)
    }
  }

  async wait(id: Id, options: WaitOptions = {}): Promise<Creation> {
    const timeoutMs = options.timeoutMs ?? 300_000
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const creation = await this.advance(id)
      if (isFinal(creation.status)) return creation
      if (Date.now() >= deadline) {
        throw new StudioError(
          'timeout',
          `Creation ${id} is still ${creation.status} after ${Math.round(timeoutMs / 1000)}s. ` +
            `Nothing is lost: wait on it again to pick it up.`,
        )
      }
      await this.sleep(options.pollMs ?? this.pollMs)
    }
  }

  /** Create and wait. Throws nothing for a failed generation: read `status` and `error` on the result. */
  async generate(input: CreateInput, options: WaitOptions = {}): Promise<Creation> {
    return this.wait(this.create(input).id, options)
  }

  /** Picks up every creation a previous process left unfinished. */
  async recover(options: WaitOptions = {}): Promise<Creation[]> {
    const open = this.store.listOpenCreations()
    return Promise.all(
      open.map(async (creation) => {
        try {
          return await this.wait(creation.id, options)
        } catch {
          return this.store.getCreation(creation.id)
        }
      }),
    )
  }

  /** Stops tracking a creation and gives its credits back. The vendor has no cancel call, so a submitted job may still finish there. */
  cancel(id: Id): Creation {
    const creation = this.store.getCreation(id)
    if (isFinal(creation.status)) return creation
    return this.store.tx(() => {
      assertTransition(creation.status, 'canceled')
      this.credits.refund(id)
      return this.store.updateCreation(id, { status: 'canceled' })
    })
  }

  /** Credits this creation has cost so far: the hold while it is open, the real charge once it is final. */
  charged(id: Id): number {
    return -this.store.ledgerFor(id).reduce((sum, entry) => sum + entry.amount, 0)
  }

  // ---- steps ----------------------------------------------------------------

  private startAttempt(creation: Creation): Creation {
    if (creation.status === 'queued') assertTransition('queued', 'running')
    return this.store.updateCreation(creation.id, { status: 'running', attempts: creation.attempts + 1 })
  }

  private succeed(creation: Creation, result: Extract<VendorResult, { state: 'succeeded' }>): Creation {
    const asset = this.assets.save(result.output, 'generated')
    const charged = result.costUsd === null ? creation.quotedCredits : usdToCredits(result.costUsd)
    return this.store.tx(() => {
      assertTransition(creation.status, 'succeeded')
      this.credits.settle(creation.id, charged)
      return this.store.updateCreation(creation.id, {
        status: 'succeeded',
        assetId: asset.id,
        costUsd: result.costUsd,
        error: null,
      })
    })
  }

  private fail(creation: Creation, error: string): Creation {
    return this.store.tx(() => {
      assertTransition(creation.status, 'failed')
      this.credits.refund(creation.id)
      return this.store.updateCreation(creation.id, { status: 'failed', error })
    })
  }

  /**
   * The call to the vendor did not complete. If a job id is already known,
   * nothing changed and the next poll will tell. If the submit itself did not
   * get through, the next advance sends it again, up to MAX_ATTEMPTS.
   */
  private vendorUnreachable(creation: Creation, err: unknown): Creation {
    if (creation.vendorJobId) return creation
    const error = errorMessage(err)
    if (creation.attempts >= MAX_ATTEMPTS) return this.fail(creation, error)
    return this.store.updateCreation(creation.id, { error })
  }

  // ---- checks ---------------------------------------------------------------

  private assertValid(model: Model, params: GenerationParams): void {
    const problems = validateParams(model, params)
    if (problems.length > 0) {
      throw new StudioError('invalid_params', `${model.id} cannot run this request: ${problems.join('; ')}`, problems)
    }
  }

  private assertWithinBudget(projectId: Id, credits: number): void {
    const budget = this.store.getProject(projectId).budgetCredits
    const left = budget - this.store.projectSpend(projectId)
    if (credits > left) {
      throw new StudioError(
        'over_budget',
        `This needs ${credits} credits and the project has ${Math.max(left, 0)} left of the ${budget} approved`,
      )
    }
  }

  private resolve(model: Model, params: GenerationParams): VendorRequest {
    const frame = (assetId: Id | null | undefined) => (assetId ? this.assets.read(assetId) : null)
    return {
      model,
      params,
      references: params.referenceAssetIds.map((assetId) => this.assets.read(assetId)),
      firstFrame: params.kind === 'video' ? frame(params.firstFrameAssetId) : null,
      lastFrame: params.kind === 'video' ? frame(params.lastFrameAssetId) : null,
    }
  }
}

function inputAssetIds(params: GenerationParams): Id[] {
  const ids = [...params.referenceAssetIds]
  if (params.kind === 'video') {
    if (params.firstFrameAssetId) ids.push(params.firstFrameAssetId)
    if (params.lastFrameAssetId) ids.push(params.lastFrameAssetId)
  }
  return ids
}
