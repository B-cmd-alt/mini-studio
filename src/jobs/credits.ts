import type { Store } from '../domain/store.ts'
import type { GenerationParams, Id } from '../domain/types.ts'
import { StudioError } from '../util/errors.ts'
import type { Model } from '../vendors/types.ts'

// One credit is one cent. Everything the user sees is in credits; dollars
// appear only where a vendor reports a cost.
export const CREDITS_PER_USD = 100

export function usdToCredits(usd: number): number {
  // Round up, so the hold is never smaller than the cost. The epsilon keeps
  // 0.12 * 100 = 12.000000000000002 from becoming 13; the max keeps 0 from becoming -0.
  return Math.max(0, Math.ceil(usd * CREDITS_PER_USD - 1e-9))
}

/** The price of a request in dollars, from the model's price table. */
export function quoteUsd(model: Model, params: GenerationParams): number {
  if (model.kind === 'image') return model.usdPerImage
  if (params.kind !== 'video') throw new StudioError('invalid_params', `${model.id} makes video`)
  const price = model.usdPerSecond[params.resolution]
  if (!price) throw new StudioError('invalid_params', `${model.id} has no price for ${params.resolution}`)
  const perSecond = params.audio ? (price.withAudio ?? price.silent) : price.silent
  return perSecond * params.durationS
}

export function quoteCredits(model: Model, params: GenerationParams): number {
  return usdToCredits(quoteUsd(model, params))
}

/**
 * The three moves on the ledger. Each can be called again for the same creation
 * without changing the balance: the unique indexes in schema.sql drop the repeat.
 */
export class Credits {
  private readonly store: Store

  constructor(store: Store) {
    this.store = store
  }

  balance(): number {
    return this.store.balance()
  }

  grant(amount: number, note?: string): void {
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new StudioError('invalid_params', 'A grant must be a positive whole number of credits')
    }
    this.store.addLedger({ creationId: null, type: 'grant', amount, note })
  }

  /** Holds `credits` for a creation. Fails if the balance cannot cover it. */
  reserve(creationId: Id, credits: number): void {
    this.store.tx(() => {
      const balance = this.store.balance()
      if (credits > balance) {
        throw new StudioError('insufficient_credits', `This needs ${credits} credits and the balance is ${balance}`)
      }
      this.store.addLedger({ creationId, type: 'reserve', amount: -credits })
    })
  }

  /** The creation succeeded. Charges the real cost and gives back the rest of the hold. */
  settle(creationId: Id, actualCredits: number): void {
    const held = this.held(creationId)
    this.store.addLedger({ creationId, type: 'settle', amount: held - actualCredits })
  }

  /** The creation failed or was canceled. Gives the whole hold back. */
  refund(creationId: Id): void {
    this.store.addLedger({ creationId, type: 'refund', amount: this.held(creationId) })
  }

  private held(creationId: Id): number {
    const reserve = this.store.ledgerFor(creationId).find((entry) => entry.type === 'reserve')
    return reserve ? -reserve.amount : 0
  }
}
