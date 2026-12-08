import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { directorTools } from '../src/agent/director.ts'
import { directorSystem } from '../src/agent/prompt.ts'
import { chatState, sendMessage, startChat } from '../src/agent/session.ts'
import { skillTools } from '../src/agent/skill-tools.ts'
import { loadSkills } from '../src/skills.ts'
import { Toolbox } from '../src/agent/tools.ts'
import { studioTools } from '../src/mcp/tools.ts'
import { NO_TRACE } from '../src/obs/trace.ts'
import { call, testStudio } from './helpers.ts'

const skills = loadSkills()

test('every skill folder has a name, a description that says when to use it, and its references', () => {
  assert.deepEqual(skills.map((skill) => skill.name), ['short-film', 'shot-plan'])
  for (const skill of skills) {
    assert.match(skill.description, /\b(Use when|Load before)\b/, `${skill.name}: the description must say when to use the skill`)
    assert.ok(skill.body.startsWith('# '), `${skill.name}: the body starts with a heading, not the front matter`)
    assert.ok(skill.references.length > 0)
  }
})

test('the director starts with the short-film procedure and only the description of other skills', () => {
  const { studio } = testStudio()
  const session = { messages: [], projectId: null, mode: 'guide' as const, autoApproveCredits: 0, pending: null }

  const system = directorSystem(studio, session, skills)

  assert.match(system, /# Your procedure \(the short-film skill\)/)
  assert.match(system, /\*\*One repair round\.\*\*/)
  assert.match(system, /# Other skills\n.*\n- shot-plan: Rules for writing, shortening and fixing the shots/)
  assert.ok(!system.includes('One place, one moment, one action'), 'the body of shot-plan is not sent until it is asked for')
})

test('a skill and its reference files are read on demand, and a wrong name says what exists', async () => {
  const toolbox = new Toolbox(skillTools(skills))
  const run = async (name: string, args: unknown) => JSON.parse((await toolbox.execute({ id: '1', name, arguments: JSON.stringify(args) })).content)

  const loaded = await run('load_skill', { name: 'shot-plan' })
  assert.match(loaded.instructions, /One place, one moment, one action/)
  assert.deepEqual(loaded.references, ['camera.md', 'examples.md'])

  assert.match((await run('read_skill_reference', { skill: 'shot-plan', file: 'references/camera.md' })).text, /slow push-in/)
  assert.match((await run('load_skill', { name: 'editing' })).error.message, /Skills: short-film, shot-plan/)
  assert.match((await run('read_skill_reference', { skill: 'shot-plan', file: '../../package.json' })).error.message, /It has: camera\.md, examples\.md/)
})

test('in a chat the director can load a skill before rewriting shots', async () => {
  const { studio } = testStudio({ replies: [call('load_skill', { name: 'shot-plan' }), 'I have the rules.'] })
  const run = startChat(studio)

  await sendMessage(studio, run.id, 'Shorten my film to three shots')

  const result = JSON.parse(chatState(studio, run.id).messages.find((m) => m.role === 'tool')?.content as string)
  assert.match(result.instructions, /Cut story beats, do not pack them/)
})

test('every tool a skill names exists, so the procedures cannot drift from the tools', () => {
  const { studio } = testStudio()
  const session = { messages: [], projectId: null, mode: 'guide' as const, autoApproveCredits: 0, pending: null }
  const known = new Set([
    ...directorTools({ studio, session, tracer: NO_TRACE }).map((tool) => tool.name),
    ...studioTools(studio).map((tool) => tool.name),
    ...skillTools(skills).map((tool) => tool.name),
    // Argument and field names the skills mention, which are not tools.
    'max_credits',
    'project_id',
  ])

  for (const skill of skills) {
    const texts = [skill.body, ...skill.references.map((file) => readFileSync(join(skill.dir, 'references', file), 'utf8'))]
    const named = texts.flatMap((text) => [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1] as string))
    assert.ok(named.length > 0, `${skill.name} names no tools`)
    for (const name of named) assert.ok(known.has(name), `${skill.name} mentions \`${name}\`, which is not a tool`)
  }
})
