import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { estimateTokens, measureHarness, parseArgs, runCli } from './context-budget.mjs'

function write(root, file, text) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  fs.writeFileSync(path.join(root, file), text)
}

function fixtureHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'context-budget-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  write(root, 'opencode.json', JSON.stringify({ instructions: ['/Users/someone/.config/opencode/rules/common/a.md'] }))
  write(root, 'rules/common/a.md', 'x'.repeat(400))
  write(root, 'rules/common/unlisted.md', 'x'.repeat(4000))
  write(root, 'rules/typescript/style.md', 'x'.repeat(80))
  write(root, 'AGENTS.md', 'x'.repeat(40))
  write(root, 'skills/alpha/SKILL.md', `---\nname: alpha\ndescription: ${'d'.repeat(30)}\n---\n${'b'.repeat(4000)}`)
  write(root, 'agents/worker.md', `---\ndescription: ${'d'.repeat(20)}\npermissions:\n${'  - action: edit\n'.repeat(40)}---\n${'p'.repeat(800)}`)
  return root
}

test('estimateTokens rounds characters divided by four up', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('abcde'), 2)
})

test('measureHarness counts listed instructions, AGENTS.md and the frontmatter of skills and agents as always on', (t) => {
  const report = measureHarness(fixtureHarness(t))
  assert.deepEqual(report.alwaysOn.instructions, [{ file: 'rules/common/a.md', tokens: 100 }])
  assert.deepEqual(report.alwaysOn.agentsMd, [{ file: 'AGENTS.md', tokens: 10 }])
  assert.equal(report.alwaysOn.skillDescriptions[0].file, 'skills/alpha/SKILL.md')
  assert.ok(report.alwaysOn.skillDescriptions[0].tokens < 20, 'Only the frontmatter of a skill is always on')
  assert.ok(report.alwaysOn.agentDescriptions[0].tokens < 15, 'Only the description of an agent is always on, not its permissions')
  assert.equal(report.alwaysOnTotal, 100 + 10 + report.alwaysOn.skillDescriptions[0].tokens + report.alwaysOn.agentDescriptions[0].tokens)
})

test('measureHarness reports language rules and skill bodies as on demand', (t) => {
  const report = measureHarness(fixtureHarness(t))
  assert.deepEqual(report.onDemand.languageRules, [{ file: 'rules/typescript', tokens: 20 }])
  assert.equal(report.onDemand.skillBodies[0].file, 'skills/alpha/SKILL.md')
  assert.ok(report.onDemand.skillBodies[0].tokens > 1000)
})

test('parseArgs reads the harness, the budget and the JSON flag', () => {
  assert.deepEqual(parseArgs(['--harness', 'h', '--max', '9000', '--json']), { harnessDir: 'h', max: 9000, json: true })
  assert.equal(parseArgs(['--max', 'many']), null)
  assert.equal(parseArgs(['--other']), null)
})

test('runCli fails when the always-on context is over the budget', (t) => {
  const harnessDir = fixtureHarness(t)
  const errors = []
  const quiet = { repoDir: '.', log: () => undefined, error: (text) => errors.push(text) }
  assert.equal(runCli(['--harness', harnessDir, '--max', '1000'], quiet), 0)
  assert.equal(runCli(['--harness', harnessDir, '--max', '50'], quiet), 1)
  assert.match(errors.join('\n'), /over the budget of 50/)
})

test('the repository harness reports every listed instruction file', () => {
  const repoHarness = path.resolve(import.meta.dirname, '..', '.opencode')
  const report = measureHarness(repoHarness)
  assert.ok(report.alwaysOn.instructions.length > 0)
  for (const item of report.alwaysOn.instructions) assert.match(item.file, /^rules\/common\/.+\.md$/)
})
