import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const SKILLS_DIR = fileURLToPath(new URL('../skills/', import.meta.url))
const SHARED_DIR = path.join(SKILLS_DIR, '_shared')

export const PORTED_SKILLS = [
  'commit-msg',
  'create-tickets',
  'debugging',
  'design-review',
  'detect-ticketing-system',
  'pick-up-jira-work',
  'receiving-code-review',
  'requesting-code-review',
  'summarize-diff',
  'test-driven-development',
  'verification-before-completion',
  'work-on-ticket',
]

// Skills whose core rule already lives in the global AGENTS.md. Run on their
// own, they doubled the eval cost (extra reviewer and auditor subagents) with
// no gain in pass rate, so Codex runs them only when asked with $name.
export const EXPLICIT_ONLY = ['requesting-code-review', 'test-driven-development', 'verification-before-completion']

// Skills that the opencode harness has and Codex deliberately leaves to its
// own orchestrator, Plan mode and plan tool. A Codex skill must not send the
// model to them.
const NOT_PORTED = [
  'brainstorming',
  'brainstorming-committee',
  'brainstorming-skip',
  'brainstorming-standard',
  'complexity-triage',
  'dispatching-parallel-agents',
  'fast-path-implementation',
  'subagent-driven-development',
  'todo-lists',
  'opencode-skill-creator',
]

// Things that exist only in the opencode harness.
const OPENCODE_ONLY = [
  [/\.\.\/\.\.\/rules\//, 'a path into the opencode rules folder'],
  [/skills\/_shared\//, 'an opencode-relative path to _shared'],
  [/~\/\.config\/opencode/, 'the opencode install folder'],
  [/\bopencode\b/i, 'the word opencode'],
  [/openai\/(easy|routine|hard|review)/, 'an opencode model alias'],
  [/\bsubagent\(/, 'the opencode subagent call'],
  [/\bsessionID\b/, 'the opencode session field'],
  [/\b(todowrite|todoread|implement_wave)\b/, 'an opencode tool'],
  [/native `?question`? tool|`question`|\bquestion:\n/, 'the opencode question tool'],
  [/\b(stack-specialist|stack-planner|complex-worker|architect-reviewer|qa-expert|code-reviewer|final-reviewer|utility)\b/, 'an opencode agent role'],
  [/routine-skill-dispatch/, 'the opencode utility dispatch'],
  [/metadata:\s*\n\s*model:/, 'an opencode model marker'],
]

function skillFiles() {
  return fs.readdirSync(SKILLS_DIR, { recursive: true })
    .filter((file) => file.endsWith('.md'))
    .map((file) => path.join(SKILLS_DIR, file))
}

function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (!match) return undefined
  return Object.fromEntries(match[1].split('\n').filter((line) => /^\w[\w-]*:/.test(line)).map((line) => {
    const at = line.indexOf(':')
    return [line.slice(0, at), line.slice(at + 1).trim().replace(/^"(.*)"$/, '$1')]
  }))
}

describe('Codex skills', () => {
  it('ports exactly the agreed skills, each with a SKILL.md whose name matches its folder', () => {
    const folders = fs.readdirSync(SKILLS_DIR).filter((name) => name !== '_shared').sort()
    assert.deepEqual(folders, PORTED_SKILLS)
    for (const name of folders) {
      const meta = frontmatter(fs.readFileSync(path.join(SKILLS_DIR, name, 'SKILL.md'), 'utf8'))
      assert.ok(meta, `${name} has no frontmatter`)
      assert.equal(meta.name, name)
      assert.ok(meta.description?.length > 20, `${name} needs a description`)
      assert.ok(meta.description.length <= 300, `${name} description is ${meta.description.length} characters`)
    }
  })

  it('keeps no reference to the opencode harness', () => {
    const problems = skillFiles().flatMap((file) => {
      const text = fs.readFileSync(file, 'utf8')
      return OPENCODE_ONLY.filter(([pattern]) => pattern.test(text)).map(([, what]) => `${path.relative(SKILLS_DIR, file)}: ${what}`)
    })
    assert.deepEqual(problems, [])
  })

  it('names no skill that Codex does not have', () => {
    const problems = skillFiles().flatMap((file) => {
      const text = fs.readFileSync(file, 'utf8')
      return NOT_PORTED.filter((name) => new RegExp(`\`${name}\``).test(text)).map((name) => `${path.relative(SKILLS_DIR, file)}: ${name}`)
    })
    assert.deepEqual(problems, [])
  })

  it('every backticked skill name refers to a ported skill', () => {
    const problems = skillFiles().flatMap((file) => {
      const text = fs.readFileSync(file, 'utf8')
      return [...text.matchAll(/`([a-z]+(?:-[a-z]+)+)` skill/g)]
        .map((match) => match[1])
        .filter((name) => !PORTED_SKILLS.includes(name))
        .map((name) => `${path.relative(SKILLS_DIR, file)}: ${name}`)
    })
    assert.deepEqual(problems, [])
  })

  it('every relative Markdown path that a skill cites exists', () => {
    const problems = skillFiles().flatMap((file) => {
      const text = fs.readFileSync(file, 'utf8')
      return [...text.matchAll(/`((?:\.\.\/|\.\/)?[\w-]+(?:\/[\w-]+)*\.md)`/g)]
        .map((match) => match[1])
        .filter((cited) => !fs.existsSync(path.resolve(path.dirname(file), cited)))
        .map((cited) => `${path.relative(SKILLS_DIR, file)}: ${cited}`)
    })
    assert.deepEqual(problems, [])
  })

  it('shares only files that some skill cites', () => {
    const cited = skillFiles().filter((file) => !file.startsWith(SHARED_DIR)).map((file) => fs.readFileSync(file, 'utf8')).join('\n')
    const unused = fs.readdirSync(SHARED_DIR).filter((name) => !cited.includes(`_shared/${name}`))
    assert.deepEqual(unused, [])
  })

  it('dispatches reviews only to the Codex agents', () => {
    const dispatch = fs.readFileSync(path.join(SHARED_DIR, 'subagent-dispatch.md'), 'utf8')
    for (const agent of ['reviewer', 'final_reviewer', 'planner', 'explorer', 'worker']) assert.match(dispatch, new RegExp(`\`${agent}\``))
    for (const name of PORTED_SKILLS) {
      const text = fs.readFileSync(path.join(SKILLS_DIR, name, 'SKILL.md'), 'utf8')
      if (/spawn_agent|dispatch/i.test(text) && name !== 'summarize-diff') {
        assert.match(text, /_shared\/subagent-dispatch\.md/, `${name} dispatches without the dispatch rules`)
      }
    }
  })

  it('runs the explicit-only skills only when asked for by name', () => {
    for (const name of PORTED_SKILLS) {
      const policyFile = path.join(SKILLS_DIR, name, 'agents', 'openai.yaml')
      const policy = fs.existsSync(policyFile) ? fs.readFileSync(policyFile, 'utf8') : ''
      const explicitOnly = /^policy:\n\s+allow_implicit_invocation:\s*false\s*$/m.test(policy)
      assert.equal(explicitOnly, EXPLICIT_ONLY.includes(name), `${name}: allow_implicit_invocation`)
    }
  })
})
