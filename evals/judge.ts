import { z } from 'zod'
import { completeStructured } from '../src/llm/structured.ts'
import type { ChatModel, ContentPart, Usage } from '../src/llm/types.ts'
import { aggregate } from './rubric.ts'
import type { Scored, SubMetric } from './rubric.ts'

export interface Judgement {
  scored: Scored
  /** The judge's one-sentence reason for each checkpoint score. */
  reasons: Record<string, string>
  usage: Usage
}

/**
 * Scores `material` against a rubric with a model. The judge must give every
 * checkpoint a 1-5 score and a reason; a reply that skips one is sent back.
 */
export async function judge(chat: ChatModel, rubric: readonly SubMetric[], material: ContentPart[]): Promise<Judgement> {
  const checkpoints = rubric.flatMap((sub) => sub.checkpoints)
  const ids = checkpoints.map((checkpoint) => checkpoint.id)
  const schema = z
    .object({
      scores: z.array(
        z.object({
          id: z.enum(ids as [string, ...string[]]),
          reason: z.string().describe('One sentence naming what you saw that decided the score'),
          score: z.literal([1, 2, 3, 4, 5]),
        }),
      ),
    })
    .refine((value) => ids.every((id) => value.scores.filter((entry) => entry.id === id).length === 1), {
      message: `Score every checkpoint exactly once: ${ids.join(', ')}`,
    })

  const guide = rubric
    .map((sub) =>
      [
        `## ${sub.dimension}: ${sub.id}`,
        ...sub.checkpoints.map(
          (c) => `- ${c.id}: ${c.question}\n    1 = ${c.anchors.low}\n    3 = ${c.anchors.mid}\n    5 = ${c.anchors.high}`,
        ),
      ].join('\n'),
    )
    .join('\n\n')

  const { value, usage } = await completeStructured(chat, 'judgement', schema, [
    {
      role: 'system',
      content:
        'You are grading the output of a film-making system against a rubric. Score each checkpoint from 1 to 5 using ' +
        'its anchors; 2 and 4 are for cases between two anchors. Judge only what is in front of you. Be strict: a 5 ' +
        'means you looked for the fault and it is not there. Write the reason before you choose the score.\n\n' +
        guide,
    },
    { role: 'user', content: material },
  ])

  return {
    scored: aggregate(rubric, Object.fromEntries(value.scores.map((entry) => [entry.id, entry.score]))),
    reasons: Object.fromEntries(value.scores.map((entry) => [entry.id, entry.reason])),
    usage,
  }
}
