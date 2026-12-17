import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { budgetProblems, codexBudgetProblems, estimateTokens, measureCodex, measureHarness, parseArgs, runCli } from './context-budget.mjs'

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
  assert.deepEqual(parseArgs(['--harness', 'h', '--max', '9000', '--json']), { harnessDir: 'h', max: 9000, json: true, budgetFile: undefined })
  assert.deepEqual(parseArgs(['--check', 'b.json']), { harnessDir: undefined, max: undefined, json: false, budgetFile: 'b.json' })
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

test('budgetProblems names the always-on total, each skill body and each language over its budget', (t) => {
  const report = measureHarness(fixtureHarness(t))
  const problems = budgetProblems(report, { alwaysOn: 50, skillBody: 500, languageRules: 10 })
  assert.equal(problems.length, 3)
  assert.match(problems[0], /always-on context is ~\d+ tokens, over the budget of 50/)
  assert.match(problems[1], /skills\/alpha\/SKILL\.md is ~\d+ tokens, over the skill budget of 500/)
  assert.match(problems[2], /rules\/typescript is ~20 tokens, over the language budget of 10/)
  assert.deepEqual(budgetProblems(report, { alwaysOn: 10000, skillBody: 10000, languageRules: 10000 }), [])
})

test('runCli --check fails with every problem when the harness is over the budget file', (t) => {
  const harnessDir = fixtureHarness(t)
  const budgetFile = path.join(harnessDir, 'budget.json')
  const errors = []
  const quiet = { repoDir: '.', log: () => undefined, error: (text) => errors.push(text) }
  fs.writeFileSync(budgetFile, JSON.stringify({ alwaysOn: 10000, skillBody: 10000, languageRules: 10000 }))
  assert.equal(runCli(['--harness', harnessDir, '--check', budgetFile], quiet), 0)
  fs.writeFileSync(budgetFile, JSON.stringify({ alwaysOn: 50, skillBody: 500, languageRules: 10 }))
  assert.equal(runCli(['--harness', harnessDir, '--check', budgetFile], quiet), 1)
  assert.match(errors.join('\n'), /over the budget of 50[\s\S]*over the skill budget of 500[\s\S]*over the language budget of 10/)
})

test('the repository harness fits its committed budget', () => {
  const repoDir = path.resolve(import.meta.dirname, '..')
  const budget = JSON.parse(fs.readFileSync(path.join(repoDir, 'lab', 'context-budget.json'), 'utf8'))
  assert.deepEqual(budgetProblems(measureHarness(path.join(repoDir, '.opencode')), budget), [])
})

test('the repository harness reports every listed instruction file', () => {
  const repoHarness = path.resolve(import.meta.dirname, '..', '.opencode')
  const report = measureHarness(repoHarness)
  assert.ok(report.alwaysOn.instructions.length > 0)
  for (const item of report.alwaysOn.instructions) assert.match(item.file, /^rules\/common\/.+\.md$/)
})

test('the Codex harness of the repository stays within its always-on budget', () => {
  const repoDir = path.resolve(import.meta.dirname, '..')
  const budget = JSON.parse(fs.readFileSync(path.join(repoDir, 'lab', 'context-budget.json'), 'utf8'))
  assert.deepEqual(codexBudgetProblems(measureCodex(path.join(repoDir, '.codex')), budget), [])
})

test('measureCodex counts the description of every Codex skill, since Codex lists them up front', () => {
  const report = measureCodex(path.resolve(import.meta.dirname, '..', '.codex'))
  const files = report.skillDescriptions.map((item) => item.file)
  assert.ok(files.includes('skills/debugging/SKILL.md'))
  assert.ok(!files.some((file) => file.includes('_shared')))
  assert.equal(report.total, report.agentsMd.tokens + report.agentDescriptions.reduce((sum, item) => sum + item.tokens, 0) + report.skillDescriptions.reduce((sum, item) => sum + item.tokens, 0))
})

test('codexBudgetProblems reports a Codex always-on context over its budget', () => {
  const problems = codexBudgetProblems({ total: 3100 }, { codexAlwaysOn: 3000 })
  assert.match(problems[0], /~3100 tokens, over the budget of 3000/)
})
