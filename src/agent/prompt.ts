import type { Studio } from '../studio.ts'
import { loadFilm, quoteFilm, shotStates } from '../workflows/film.ts'
import { skillIndex } from '../skills.ts'
import type { Skill } from '../skills.ts'
import type { SessionState } from './state.ts'

// The system prompt has three parts. Who the agent is and the rules of this
// harness, which never change. The procedure, which is the short-film skill:
// the same SKILL.md an outside agent reads when it drives the studio over MCP.
// And the state of the film right now, rebuilt from the database before every
// model call; the model is told to trust it over anything it remembers.

const ROLE =
  "You are the director's assistant in a small video studio. You turn a user's idea into a short film made of " +
  'AI-generated clips. The plan of the film is stored outside this conversation. You change it with tools, and its ' +
  'current state is shown to you at the end of these instructions before every reply.'

const RULES = `# Rules of this studio
- The current state below is the truth. Do not rely on what an earlier tool result said.
- To ask for approval call request_approval. It shows the user the exact cost, and your turn ends until they answer. You cannot approve anything yourself.
- Never state a cost that did not come from a tool or from the current state.
- When a tool returns an error, read it and fix the call. Do not send the same call again unchanged.
- Before you write a new shot, rewrite one, shorten the film, or repair a shot the review failed, load the shot-plan skill with load_skill. Once per conversation is enough.
- When the user tells you a lasting preference, save it with remember, scope "user". Follow what memory says about the user unless they say otherwise now.
- Reply in a few plain sentences. No headings.`

// Used only when the skills folder is missing, so the agent still has a procedure.
const FALLBACK_PROCEDURE = `# Your procedure
1. A new idea: call plan_shots once. Do not write the script yourself.
2. Show the plan briefly and ask what to change.
3. Apply changes with the update tools, changing only what was asked for.
4. Call request_approval before anything is generated, and stop.
5. Once approved call render_film, then review_film.
6. Fix a shot the review clearly failed, once, with approval for the extra cost.
7. Report what was made, what it cost, and what the review found.`

const MODE_NOTES = {
  guide: 'Mode: guide. Stop and ask the user after showing the plan and before any spending.',
  auto: 'Mode: auto ("just make it"). Do not stop to ask about the plan: plan, call request_approval, render, review, then report.',
} as const

/** The skill the director follows from the first message. The others are loaded on demand. */
const PROCEDURE_SKILL = 'short-film'

export function directorSystem(studio: Studio, session: SessionState, skills: readonly Skill[] = []): string {
  const procedure = skills.find((skill) => skill.name === PROCEDURE_SKILL)
  const others = skills.filter((skill) => skill.name !== PROCEDURE_SKILL)
  return [
    ROLE,
    procedure ? `# Your procedure (the ${procedure.name} skill)\n\n${procedure.body}` : FALLBACK_PROCEDURE,
    others.length > 0 ? `# Other skills\nRead one with load_skill when the task matches its description.\n${skillIndex(others)}` : '',
    RULES,
    MODE_NOTES[session.mode],
    stateSnapshot(studio, session),
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** The film, the money and the memory as they are right now, in a form short enough to send on every call. */
export function stateSnapshot(studio: Studio, session: SessionState): string {
  const lines: string[] = ['# Current state', `Credit balance: ${studio.credits.balance()}`]

  const userMemory = studio.store.listMemory('user', 'user')
  lines.push('', '## What you know about the user')
  lines.push(...(userMemory.length > 0 ? userMemory.map((item) => `- ${item.key}: ${item.value}`) : ['- nothing yet']))

  if (!session.projectId) {
    lines.push('', '## Film', 'No film yet.')
    return lines.join('\n')
  }

  const film = loadFilm(studio.store, session.projectId)
  const { project } = film
  const states = shotStates(film)
  const quote = quoteFilm(studio, project.id)
  const name = (id: string): string => film.characters.find((c) => c.id === id)?.name ?? '?'

  lines.push(
    '',
    `## Film: ${project.title}`,
    `Style: ${project.style}`,
    `Settings: ${project.aspectRatio}, ${project.resolution}, ${project.audio ? 'with audio' : 'silent'}; pictures by ${project.imageModel}, clips by ${project.videoModel}`,
    '',
    'Script:',
    ...(film.script?.text ?? '').split('\n').map((line) => `  ${line}`),
    '',
    'Characters:',
    ...film.characters.map((c) => `- ${c.name}: ${c.description}`),
    'Locations:',
    ...film.locations.map((l) => `- ${l.name}: ${l.description}`),
    '',
    `Shots (${film.shots.length}, ${quote.totalSeconds}s in total):`,
    ...film.shots.map((shot, i) => {
      const place = film.locations.find((l) => l.id === shot.locationId)?.name ?? '?'
      const who = shot.characterIds.map(name).join(', ') || 'nobody'
      const state = `picture ${states[i]?.keyframe}, clip ${states[i]?.clip}`
      const extra = [shot.camera && `camera: ${shot.camera}`, shot.dialogue && `says: "${shot.dialogue}"`].filter(Boolean).join('; ')
      return `${shot.idx}. [${shot.durationS}s] ${place} | ${who} | ${state} | ${shot.description}${extra ? ` (${extra})` : ''}`
    }),
    '',
    quote.steps.length === 0
      ? 'Everything is rendered and up to date.'
      : `Not rendered or out of date: ${quote.steps.map((step) => step.label).join(', ')}. Bringing it up to date costs ${quote.credits} credits.`,
    `Spent on this film so far: ${quote.spent} credits. Approved and not yet used: ${Math.max(quote.budget - quote.spent, 0)} credits.`,
    `Final cut: ${project.finalAssetId ? (quote.steps.length === 0 ? 'ready' : 'exists but is out of date') : 'not made yet'}`,
  )
  if (session.pending) lines.push(`Waiting for the user to answer a quote of ${session.pending.credits} credits.`)

  const projectMemory = studio.store.listMemory('project', project.id)
  if (projectMemory.length > 0) {
    lines.push('', '## Notes on this film', ...projectMemory.map((item) => `- ${item.key}: ${item.value}`))
  }
  return lines.join('\n')
}
