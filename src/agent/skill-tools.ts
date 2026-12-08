import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { Skill } from '../skills.ts'
import { StudioError } from '../util/errors.ts'
import { defineTool } from './tools.ts'
import type { Tool } from './tools.ts'

/** The two tools that let an agent read a skill it has only seen the description of. */
export function skillTools(skills: readonly Skill[]): Tool<any>[] {
  const find = (name: string): Skill => {
    const skill = skills.find((s) => s.name === name)
    if (!skill) throw new StudioError('not_found', `No skill named "${name}". Skills: ${skills.map((s) => s.name).join(', ')}`)
    return skill
  }
  return [
    defineTool({
      name: 'load_skill',
      description: 'Read a skill: the full procedure for a kind of task. The list of skills is in your instructions.',
      effect: 'read',
      schema: z.object({ name: z.string() }),
      run(args) {
        const skill = find(args.name)
        return { name: skill.name, instructions: skill.body, references: skill.references }
      },
    }),
    defineTool({
      name: 'read_skill_reference',
      description: 'Read one reference file of a skill, by the file name the skill mentions.',
      effect: 'read',
      schema: z.object({ skill: z.string(), file: z.string() }),
      run(args) {
        const skill = find(args.skill)
        const file = args.file.replace(/^references\//, '')
        if (!skill.references.includes(file)) {
          throw new StudioError('not_found', `${skill.name} has no reference "${args.file}". It has: ${skill.references.join(', ')}`)
        }
        return { file, text: readFileSync(join(skill.dir, 'references', file), 'utf8') }
      },
    }),
  ]
}
