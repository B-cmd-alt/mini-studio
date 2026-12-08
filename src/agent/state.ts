import type { Id, ProjectMode } from '../domain/types.ts'
import type { Message } from '../llm/types.ts'

/** A quote the user has been shown and has not answered yet. */
export interface PendingApproval {
  credits: number
  steps: string[]
  totalSeconds: number
}

/**
 * Everything a chat needs to carry on in a later process. It is saved to the
 * run row after every step. The plan itself is not here: it lives in its own
 * tables and is read fresh each time.
 */
export interface SessionState {
  messages: Message[]
  projectId: Id | null
  /** guide: stop and ask at each stage. auto: "just make it". */
  mode: ProjectMode
  /** Total spend on the film that is approved without asking. Only applies in auto mode, and the user sets it. */
  autoApproveCredits: number
  pending: PendingApproval | null
  /** How many times the review has failed each shot, by shot number. This is what limits repairs to one per shot. */
  failedReviews?: Record<string, number>
}
