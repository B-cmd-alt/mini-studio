// The judge's rubric.
//
// Dimension, sub-metric and checkpoint names follow DirectorBench (arXiv
// 2605.30090, Table 2), so results can be read against that paper. The paper
// publishes the names only: the question and the anchors for each checkpoint
// below are written for this project. Audio checkpoints are left out because
// the films here are silent. "Plan craft" is this project's own addition.

export interface Checkpoint {
  id: string
  question: string
  /** What a 1, a 3 and a 5 look like. 2 and 4 fall between. */
  anchors: { low: string; mid: string; high: string }
}

export interface SubMetric {
  id: string
  dimension: string
  checkpoints: Checkpoint[]
}

/** Judged from the text of the plan alone: script, cast, shot list. */
export const PLAN_RUBRIC: SubMetric[] = [
  {
    id: 'script_reasonableness',
    dimension: 'Script & Narrative',
    checkpoints: [
      {
        id: 'event_chain_logic',
        question: 'Does each shot follow from the one before, so the story can be followed from the shot list alone?',
        anchors: {
          low: 'Shots are unrelated or contradict each other.',
          mid: 'The story can be followed but a step is missing or out of order.',
          high: 'Every shot follows from the last and nothing needed is missing.',
        },
      },
      {
        id: 'character_motivation',
        question: 'Is it clear why the characters do what they do?',
        anchors: {
          low: 'Actions have no visible reason.',
          mid: 'The main action is motivated; others are arbitrary.',
          high: 'What each character does follows from what they want or what just happened.',
        },
      },
      {
        id: 'pacing_structure',
        question: 'Is there a setup, a turn and an ending, with the length spent where it matters?',
        anchors: {
          low: 'No arc: it starts and stops.',
          mid: 'An arc exists but one part is rushed or dragged out.',
          high: 'Setup, turn and ending are each present and given fitting length.',
        },
      },
      {
        id: 'internal_consistency',
        question: 'Do the script, the cast list, the locations and the shots agree with each other?',
        anchors: {
          low: 'Shots use characters, places or events the script does not have, or contradict it.',
          mid: 'One small mismatch.',
          high: 'They agree throughout.',
        },
      },
    ],
  },
  {
    id: 'narrative_richness',
    dimension: 'Script & Narrative',
    checkpoints: [
      {
        id: 'premise_originality',
        question: 'Does the story do something with the idea, beyond restating it?',
        anchors: {
          low: 'It restates the idea.',
          mid: 'A stock treatment of the idea.',
          high: 'A specific, memorable take that still fits the brief.',
        },
      },
      {
        id: 'visual_creativity',
        question: 'Do the shots give the image and video models something specific to show?',
        anchors: {
          low: 'Generic shots that could belong to any story.',
          mid: 'Some specific images among generic ones.',
          high: 'Most shots have a concrete, visual action or detail.',
        },
      },
    ],
  },
  {
    id: 'plan_craft',
    dimension: 'Plan',
    checkpoints: [
      {
        id: 'one_action_per_shot',
        question: 'Does each shot show one action in one place, rather than a sequence of events?',
        anchors: {
          low: 'Most shots pack several actions or events.',
          mid: 'One or two shots hold more than one action.',
          high: 'Every shot is a single action.',
        },
      },
      {
        id: 'requirements_followed',
        question: 'Does the plan do what the brief asked: audience, length, number of scenes or shots, style?',
        anchors: {
          low: 'A stated requirement is ignored.',
          mid: 'Requirements are met loosely or one is borderline.',
          high: 'Every stated requirement is met.',
        },
      },
    ],
  },
]

/** Judged from the rendered film: each shot's key picture and frames of its clip, beside its storyboard entry. */
export const FILM_RUBRIC: SubMetric[] = [
  {
    id: 'temporal_coherence',
    dimension: 'Visual',
    checkpoints: [
      {
        id: 'char_face_consistency',
        question: 'Does each character have the same face and body across all the shots it is in?',
        anchors: { low: 'A character is unrecognisable between shots.', mid: 'Recognisable, with visible drift.', high: 'The same in every shot.' },
      },
      {
        id: 'char_clothing_consistency',
        question: 'Do clothing, colors and accessories stay the same across shots?',
        anchors: { low: 'They change between shots.', mid: 'One item changes or disappears.', high: 'Unchanged throughout.' },
      },
      {
        id: 'background_consistency',
        question: 'Does a place look like the same place every time it appears?',
        anchors: { low: 'The same location looks like different places.', mid: 'The same place with noticeable differences.', high: 'Clearly the same place each time.' },
      },
      {
        id: 'object_permanence',
        question: 'Within a clip, do characters and objects persist, without appearing, vanishing or duplicating?',
        anchors: { low: 'Characters or objects appear, vanish or duplicate in several clips.', mid: 'It happens once.', high: 'It does not happen.' },
      },
    ],
  },
  {
    id: 'text_video_consistency',
    dimension: 'Cross-Modal',
    checkpoints: [
      {
        id: 'scene_presence',
        question: 'Is the action each storyboard entry describes actually shown?',
        anchors: { low: 'Most described actions are not shown.', mid: 'About half are shown.', high: 'Every described action is shown.' },
      },
      {
        id: 'character_matching',
        question: 'Are the characters in each shot the ones the entry lists, each exactly once?',
        anchors: { low: 'Wrong, missing or extra characters in most shots.', mid: 'One shot has a wrong, missing or extra character.', high: 'Exactly the listed characters in every shot.' },
      },
      {
        id: 'hallucinated_content',
        question: 'Is the film free of things nobody asked for: extra characters, text, logos, unrelated objects?',
        anchors: { low: 'Unrequested content in most shots.', mid: 'In one shot.', high: 'None.' },
      },
      {
        id: 'setting_accuracy',
        question: 'Does each shot take place where its entry says?',
        anchors: { low: 'Most shots are in the wrong place.', mid: 'One shot is.', high: 'Every shot is in the right place.' },
      },
    ],
  },
  {
    id: 'generation_stability',
    dimension: 'Stability',
    checkpoints: [
      {
        id: 'visual_artifact_frequency',
        question: 'Are the frames free of malformed anatomy, merged bodies, smearing and glitches?',
        anchors: { low: 'Artifacts in most shots.', mid: 'In one shot.', high: 'None visible.' },
      },
      {
        id: 'temporal_degradation',
        question: 'Do clips hold their quality from first frame to last?',
        anchors: { low: 'Clips fall apart toward the end.', mid: 'One clip degrades.', high: 'Quality holds in every clip.' },
      },
    ],
  },
]

export interface Scored {
  checkpoints: Record<string, number>
  subMetrics: Record<string, number>
  dimensions: Record<string, number>
  overall: number
}

/** Turns 1-5 checkpoint scores into 0-1 scores per sub-metric, per dimension and overall. Each level is a plain mean. */
export function aggregate(rubric: readonly SubMetric[], scores: Record<string, number>): Scored {
  const mean = (values: number[]): number => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length)
  const round = (value: number): number => Math.round(value * 1000) / 1000
  const checkpoints: Record<string, number> = {}
  const subMetrics: Record<string, number> = {}
  const byDimension = new Map<string, number[]>()
  for (const sub of rubric) {
    const values = sub.checkpoints.flatMap((checkpoint) => {
      const score = scores[checkpoint.id]
      if (score === undefined) return []
      checkpoints[checkpoint.id] = round((score - 1) / 4)
      return [(score - 1) / 4]
    })
    if (values.length === 0) continue
    subMetrics[sub.id] = round(mean(values))
    byDimension.set(sub.dimension, [...(byDimension.get(sub.dimension) ?? []), mean(values)])
  }
  const dimensions = Object.fromEntries([...byDimension].map(([name, values]) => [name, round(mean(values))]))
  return { checkpoints, subMetrics, dimensions, overall: round(mean(Object.values(dimensions))) }
}
