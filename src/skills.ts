import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StudioError } from './util/errors.ts'

// Agent Skills: a folder per skill with a SKILL.md (name and description in
// the front matter, the procedure in the body) and reference files beside it.
// The agent always sees the names and descriptions; it reads a body or a
// reference only when the task calls for it. That keeps long procedures out of
// every request while leaving them one tool call away.

export interface Skill {
  name: string
  description: string
  /** SKILL.md without the front matter. */
  body: string
  /** Files under references/, by name. */
  references: string[]
  dir: string
}

export const SKILLS_DIR = fileURLToPath(new URL('../skills', import.meta.url))

export function loadSkills(dir: string = SKILLS_DIR): Skill[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, 'SKILL.md')))
    .map((entry) => parseSkill(join(dir, entry.name)))
    .sort((a, b) => a.name.localeCompare(b.name))
}

function parseSkill(dir: string): Skill {
  const text = readFileSync(join(dir, 'SKILL.md'), 'utf8')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)
  if (!match) throw new StudioError('config', `${dir}/SKILL.md has no front matter`)
  const fields = new Map<string, string>()
  for (const line of (match[1] ?? '').split('\n')) {
    const colon = line.indexOf(':')
    if (colon > 0) fields.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim())
  }
  const name = fields.get('name')
  const description = fields.get('description')
  if (!name || !description) throw new StudioError('config', `${dir}/SKILL.md needs a name and a description`)
  const refs = join(dir, 'references')
  return {
    name,
    description,
    body: (match[2] ?? '').trim(),
    references: existsSync(refs) ? readdirSync(refs).filter((file) => file.endsWith('.md')).sort() : [],
    dir,
  }
}

/** One line per skill, for the system prompt. */
export function skillIndex(skills: readonly Skill[]): string {
  return skills.map((skill) => `- ${skill.name}: ${skill.description}`).join('\n')
}

/** The body of one skill, or an empty string when it is not installed. */
export function skillBody(name: string, skills: readonly Skill[] = loadSkills()): string {
  return skills.find((skill) => skill.name === name)?.body ?? ''
}

/** The text under each "## " heading of a skill body, by heading. */
export function skillSections(body: string): Map<string, string> {
  const sections = new Map<string, string>()
  for (const part of body.split(/\n(?=## )/)) {
    const match = /^## (.+)\n([\s\S]*)$/.exec(part)
    if (match) sections.set((match[1] as string).trim(), (match[2] as string).trim())
  }
  return sections
}
