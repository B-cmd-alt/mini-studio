import type { CreationStatus } from '../domain/types.ts'
import { StudioError } from '../util/errors.ts'

// Every status change a creation can make. A retry stays in `running`: it is a
// second attempt at the same step, not a new state.
const NEXT: Record<CreationStatus, readonly CreationStatus[]> = {
  queued: ['running', 'canceled'],
  running: ['succeeded', 'failed', 'canceled'],
  succeeded: [],
  failed: [],
  canceled: [],
}

export function isFinal(status: CreationStatus): boolean {
  return NEXT[status].length === 0
}

export function assertTransition(from: CreationStatus, to: CreationStatus): void {
  if (!NEXT[from].includes(to)) {
    throw new StudioError('invalid_transition', `A creation cannot go from ${from} to ${to}`)
  }
}
