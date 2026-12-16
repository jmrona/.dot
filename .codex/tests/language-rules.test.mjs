import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  handleEvent,
  languagesForPaths,
  loadCatalogue,
  manifestLanguages,
  parseRuleFile,
  patchPaths,
} from '../hooks/language-rules-lib.mjs'

const RULES_DIR = fileURLToPath(new URL('../../.opencode/rules/', import.meta.url))
const catalogue = loadCatalogue(RULES_DIR)

function project(files) {
  const root = mkdtempSync(join(tmpdir(), 'codex-lr-project-'))
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

function deps() {
  return { catalogue, stateDir: mkdtempSync(join(tmpdir(), 'codex-lr-state-')) }
}

const TS_PATCH = '*** Begin Patch\n*** Update File: src/price.ts\n@@\n-a\n+b\n*** End Patch'

describe('rule files', () => {
  it('reads the globs of the frontmatter and drops it from the body', () => {
    const rule = parseRuleFile('---\n# note\nglobs: **/*.ts, **/*.tsx\n---\n\n# Title\n\nBody')
    assert.deepEqual(rule.globs, ['**/*.ts', '**/*.tsx'])
    assert.equal(rule.body, '# Title\n\nBody')
  })

  it('loads every language of the opencode rules with its globs', () => {
    assert.deepEqual([...catalogue.keys()].sort(), ['go', 'javascript', 'php', 'python', 'rust', 'typescript'])
    assert.ok(catalogue.get('typescript').globs.includes('**/*.tsx'))
  })
})

describe('manifest detection', () => {
  it('counts a tsconfig folder as TypeScript and not also as JavaScript', () => {
    const root = project({ 'package.json': '{}', 'tsconfig.json': '{}' })
    assert.deepEqual([...manifestLanguages(root)], ['typescript'])
  })

  it('finds manifests one folder down and skips vendored folders', () => {
    const root = project({ 'api/composer.json': '{}', 'node_modules/x/go.mod': '', 'cli/Cargo.toml': '' })
    assert.deepEqual([...manifestLanguages(root)].sort(), ['php', 'rust'])
  })
})

describe('patch paths', () => {
  it('reads added, updated, deleted and moved files from a patch', () => {
    const patch = '*** Add File: a.go\n*** Update File: b.php\n*** Move to: c.rs\n*** Delete File: d.py'
    assert.deepEqual(patchPaths(patch), ['a.go', 'b.php', 'c.rs', 'd.py'])
  })

  it('matches an absolute path inside the project against the rule globs', () => {
    const found = languagesForPaths(['/work/app/src/Discount.php'], '/work/app', catalogue)
    assert.deepEqual([...found], ['php'])
  })
})

describe('session start', () => {
  it('adds the rules of the manifest languages as context', () => {
    const root = project({ 'composer.json': '{}' })
    const output = handleEvent({ hook_event_name: 'SessionStart', session_id: 's1', cwd: root }, deps())
    assert.match(output.hookSpecificOutput.additionalContext, /^# PHP rules/)
    assert.doesNotMatch(output.hookSpecificOutput.additionalContext, /TypeScript rules/)
  })

  it('adds nothing in a project without manifests', () => {
    const output = handleEvent({ hook_event_name: 'SessionStart', session_id: 's1', cwd: project({}) }, deps())
    assert.equal(output, undefined)
  })

  it('gives the languages loaded later back after a compaction', () => {
    const shared = deps()
    const root = project({})
    handleEvent({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: root, tool_input: { command: TS_PATCH } }, shared)
    const output = handleEvent({ hook_event_name: 'SessionStart', source: 'compact', session_id: 's1', cwd: root }, shared)
    assert.match(output.hookSpecificOutput.additionalContext, /# TypeScript rules/)
  })
})

describe('patches', () => {
  it('denies the first patch of a language that is not loaded and returns its rules', () => {
    const event = { hook_event_name: 'PreToolUse', session_id: 's1', cwd: project({}), tool_input: { command: TS_PATCH } }
    const output = handleEvent(event, deps())
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny')
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /# TypeScript rules/)
  })

  it('lets the patch through once the language is loaded', () => {
    const shared = deps()
    const event = { hook_event_name: 'PreToolUse', session_id: 's1', cwd: project({}), tool_input: { command: TS_PATCH } }
    handleEvent(event, shared)
    assert.equal(handleEvent(event, shared), undefined)
  })

  it('lets a patch through when session start already loaded its language', () => {
    const shared = deps()
    const root = project({ 'tsconfig.json': '{}' })
    handleEvent({ hook_event_name: 'SessionStart', session_id: 's1', cwd: root }, shared)
    const event = { hook_event_name: 'PreToolUse', session_id: 's1', cwd: root, tool_input: { command: TS_PATCH } }
    assert.equal(handleEvent(event, shared), undefined)
  })

  it('lets a patch of files without language rules through', () => {
    const patch = '*** Update File: README.md\n*** Add File: docs/notes.txt'
    const event = { hook_event_name: 'PreToolUse', session_id: 's1', cwd: project({}), tool_input: { command: patch } }
    assert.equal(handleEvent(event, deps()), undefined)
  })
})

describe('subagents', () => {
  it('gives a subagent the languages that its parent session loaded', () => {
    const shared = deps()
    const root = project({})
    handleEvent({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: root, tool_input: { command: TS_PATCH } }, shared)
    const output = handleEvent({ hook_event_name: 'SubagentStart', session_id: 's1', cwd: root }, shared)
    assert.match(output.hookSpecificOutput.additionalContext, /# TypeScript rules/)
  })
})
