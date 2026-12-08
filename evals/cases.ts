import type { PlanLimits } from './checks.ts'

/** An idea to plan (and, at the film level, to render), with what the result must satisfy. */
export interface FilmCase {
  id: string
  /** Where the case comes from. */
  source: string
  idea: string
  requirements?: string
  style?: string
  shots?: number
  limits: PlanLimits
}

export const FILM_CASES: FilmCase[] = [
  {
    id: 'vimax-cat-dog',
    source: 'The example in the ViMax README (github.com/HKUDS/ViMax), so the output can be set beside an open-source system on the same input',
    idea: 'If a cat and a dog are best friends, what would happen when they meet a new cat?',
    requirements: 'For children, do not exceed 3 scenes.',
    limits: { maxLocations: 3, maxShots: 12 },
  },
  {
    id: 'directorbench-rain',
    source: 'The example instruction in the DirectorBench paper (arXiv 2605.30090)',
    idea: 'Generate a romantic story of a girl chasing a boy in the rain, featuring a complete three-act arc.',
    limits: { maxShots: 12, minShots: 3 },
  },
  {
    id: 'aesop-tortoise-hare',
    source: "Aesop's fable, in the shape of the StoryEngine benchmark (arXiv 2609.33627): 10 shots, 2 locations, 2 named characters",
    idea: 'The tortoise and the hare race through the forest. The hare naps and the tortoise wins.',
    requirements: 'Exactly 10 shots, two locations, two characters: Tortoise and Hare.',
    shots: 10,
    limits: { minShots: 10, maxShots: 10, maxLocations: 2 },
  },
]
