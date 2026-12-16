import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { applyTarget, codexCanary, execPolicyProblem, previewTarget, renderTemplate } from '../promote.mjs'
import { listManagedEntries } from './managed-paths.mjs'

const REPO_DIR = path.resolve(import.meta.dirname, '..', '..')
const APP_CONFIG = 'notify = ["/Apps/Sky", "turn-ended"]\n\n[desktop]\nconversationDetailMode = "STEPS_COMMANDS"\n'

function codexTarget(t) {
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'))
  t.after(() => fs.rmSync(targetDir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(targetDir, 'config.toml'), APP_CONFIG)
  fs.mkdirSync(path.join(targetDir, 'sessions'))
  fs.writeFileSync(path.join(targetDir, 'auth.json'), '{"token":"keep"}')
  return { name: 'codex', flavour: 'codex', sourceDir: path.join(REPO_DIR, '.codex'), targetDir }
}

test('the codex layout borrows the git-guard modules and the language rules from the other harnesses', () => {
  const entries = listManagedEntries(path.join(REPO_DIR, '.codex'), 'codex')
  const byPath = Object.fromEntries(entries.map((entry) => [entry.relativePath, entry]))
  assert.equal(byPath['hooks/git-guard'].source, path.join(REPO_DIR, '.claude', 'mods', 'git-guard', 'hooks'))
  assert.equal(byPath['language-rules'].source, path.join(REPO_DIR, '.opencode', 'rules'))
  assert.deepEqual(byPath['language-rules'].excludes, ['/common'])
  assert.equal(byPath['hooks.json'].kind, 'template')
  assert.equal(byPath['config.toml'].kind, 'toml')
})

test('renderTemplate fills in the node binary and the Codex home', () => {
  const text = renderTemplate('"{{NODE}}" "{{CODEX_HOME}}/hooks/x.mjs"', { nodePath: '/opt/node', codexHome: '/Users/me/.codex' })
  assert.equal(text, '"/opt/node" "/Users/me/.codex/hooks/x.mjs"')
})

test('applying the codex target installs the harness and leaves the app files alone', (t) => {
  const target = codexTarget(t)
  applyTarget(target)
  const read = (relativePath) => fs.readFileSync(path.join(target.targetDir, relativePath), 'utf8')
  assert.match(read('AGENTS.md'), /^# Working Agreements/)
  assert.ok(fs.existsSync(path.join(target.targetDir, 'agents', 'planner.toml')))
  assert.ok(fs.existsSync(path.join(target.targetDir, 'hooks', 'git-guard', 'command-text.ts')))
  assert.ok(!fs.existsSync(path.join(target.targetDir, 'hooks', 'git-guard', 'register.ts')))
  assert.ok(fs.existsSync(path.join(target.targetDir, 'language-rules', 'php', 'coding-style.md')))
  assert.ok(!fs.existsSync(path.join(target.targetDir, 'language-rules', 'common')))
  assert.doesNotMatch(read('hooks.json'), /\{\{/)
  assert.match(read('config.toml'), /^notify = /m)
  assert.match(read('config.toml'), /^review_model = "gpt-6\.3-astra"$/m)
  assert.equal(read('auth.json'), '{"token":"keep"}')
  assert.ok(fs.existsSync(path.join(target.targetDir, 'sessions')))
})

test('a second promote of the codex target changes nothing', (t) => {
  const target = codexTarget(t)
  applyTarget(target)
  const { changes } = previewTarget(target)
  assert.deepEqual(changes, { added: [], changed: [], deleted: [] })
})

test('the installed hooks pass the canary checks that do not need the codex binary', (t) => {
  const target = codexTarget(t)
  applyTarget(target)
  const outcome = codexCanary({ codexDir: target.targetDir })
  assert.doesNotMatch(outcome.detail, /git-guard|language-rules/)
})

test('execPolicyProblem accepts only a forbidden decision for git push', () => {
  assert.equal(execPolicyProblem({ status: 0, stdout: '{"matchedRules":[],"decision":"forbidden"}' }), null)
  assert.match(execPolicyProblem({ status: 0, stdout: '{"matchedRules":[]}' }), /no decision/)
  assert.match(execPolicyProblem({ error: { code: 'ENOENT' } }), /not on the PATH/)
})
