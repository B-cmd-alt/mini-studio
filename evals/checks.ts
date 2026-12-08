import type { FilmView } from '../src/views.ts'

// Checks that need no model: they read a plan, or the record of what an agent
// did, and say pass or fail with the evidence. They are free and give the same
// answer every time, so they run first and gate the judged evals.

export interface Check {
  name: string
  pass: boolean
  /** What was found. Shown in the scorecard when the check fails. */
  detail: string
}

export const check = (name: string, pass: boolean, detail = ''): Check => ({ name, pass, detail })

export interface PlanLimits {
  minShots?: number
  maxShots?: number
  maxLocations?: number
  maxSeconds?: number
}

export function sentenceCount(text: string): number {
  return text.split(/[.!?]+(?:\s|$)/).filter((part) => part.trim().length > 0).length
}

/**
 * A run of four or more words that a shot shares with a character's
 * description: the shot is restating what the character looks like.
 */
export function repeatedAppearance(shot: string, descriptions: readonly string[]): string | null {
  const words = (text: string): string[] => text.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter(Boolean)
  const shotText = ` ${words(shot).join(' ')} `
  for (const description of descriptions) {
    const tokens = words(description)
    for (let i = 0; i + 4 <= tokens.length; i++) {
      const phrase = tokens.slice(i, i + 4).join(' ')
      if (shotText.includes(` ${phrase} `)) return phrase
    }
  }
  return null
}

/** What can be said about a plan without rendering it. */
export function planChecks(film: FilmView, limits: PlanLimits = {}): Check[] {
  const checks: Check[] = []
  const shots = film.shots

  checks.push(check('plan_can_render', film.problems.length === 0, film.problems.join('; ')))

  if (limits.minShots !== undefined || limits.maxShots !== undefined) {
    const min = limits.minShots ?? 1
    const max = limits.maxShots ?? Infinity
    checks.push(check('shot_count_in_range', shots.length >= min && shots.length <= max, `${shots.length} shots, wanted ${min} to ${max}`))
  }
  if (limits.maxLocations !== undefined) {
    const used = new Set(shots.map((shot) => shot.location)).size
    checks.push(check('location_count_in_range', used <= limits.maxLocations, `${used} locations used, at most ${limits.maxLocations} wanted`))
  }
  if (limits.maxSeconds !== undefined) {
    checks.push(check('length_in_range', film.totalSeconds <= limits.maxSeconds, `${film.totalSeconds}s, at most ${limits.maxSeconds}s wanted`))
  }

  const long = shots.filter((shot) => sentenceCount(shot.description) > 2)
  checks.push(check('shots_are_short', long.length === 0, long.map((shot) => `shot ${shot.shot} has ${sentenceCount(shot.description)} sentences`).join('; ')))

  const descriptions = film.characters.map((character) => character.description)
  const restating = shots.flatMap((shot) => {
    const phrase = repeatedAppearance(shot.description, descriptions)
    return phrase ? [`shot ${shot.shot} repeats "${phrase}"`] : []
  })
  checks.push(check('shots_do_not_restate_appearance', restating.length === 0, restating.join('; ')))

  const crowded = shots.filter((shot) => shot.characters.length > 3)
  checks.push(check('at_most_three_characters_per_shot', crowded.length === 0, crowded.map((shot) => `shot ${shot.shot} has ${shot.characters.length}`).join('; ')))

  const unused = film.characters.filter((character) => !shots.some((shot) => shot.characters.includes(character.name)))
  checks.push(check('every_character_appears', unused.length === 0, unused.map((character) => `${character.name} is in no shot`).join('; ')))

  const empty = shots.filter((shot) => shot.characters.length === 0 && film.characters.length > 0)
  checks.push(check('every_shot_lists_who_is_in_it', empty.length === 0, empty.map((shot) => `shot ${shot.shot} lists nobody`).join('; ')))

  return checks
}

/** Every "N credits" figure in a piece of text. */
export function creditFigures(text: string): number[] {
  return [...text.matchAll(/(\d[\d,]*)\s+credits?\b/gi)].map((match) => Number((match[1] as string).replace(/,/g, '')))
}
