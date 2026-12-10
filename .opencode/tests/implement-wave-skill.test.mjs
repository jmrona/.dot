import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const root = new URL('../', import.meta.url)

function read(path) {
  return readFileSync(new URL(path, root), 'utf8')
}

const skill = () => read('skills/subagent-driven-development/SKILL.md') + '\n' + read('skills/subagent-driven-development/manual-pipeline.md')
const implementer = () => read('skills/subagent-driven-development/implementer-prompt.md')
const reviewer = () => read('skills/subagent-driven-development/reviewer-prompt.md')
const pluginReadme = () => read('plugins/implementer/README.md')

test('skill tells the orchestrator to call implement_wave once per wave', () => {
  assert.match(skill(), /MUST[^.]*call the `implement_wave` tool for each wave/i)
})

test('skill names the implement_wave section before the per-wave pipeline', () => {
  const body = skill()
  const section = body.indexOf('## Running a Wave with implement_wave')
  assert.ok(section >= 0, 'section exists')
  assert.ok(section < body.indexOf('## Per-Wave Pipeline'), 'section comes first')
})

test('skill keeps the per-wave pipeline as the fallback when implement_wave is unavailable', () => {
  assert.match(skill(), /not available[^.]*Per-Wave Pipeline/i)
})

test('skill does not ask for background true', () => {
  assert.doesNotMatch(skill(), /background: true/)
})

test('implementer prompt does not ask for background true', () => {
  assert.doesNotMatch(implementer(), /background: true/)
})

test('reviewer prompt does not ask for background true', () => {
  assert.doesNotMatch(reviewer(), /background: true/)
})

test('skill lets implement_wave read the prompt templates instead of passing them as arguments', () => {
  const body = skill()
  const section = body.slice(body.indexOf('## Running a Wave with implement_wave'), body.indexOf('## Per-Wave Pipeline'))
  assert.doesNotMatch(section, /`prompts`:/)
  assert.match(section, /`implement_wave` reads `\.\/implementer-prompt\.md` and `\.\/reviewer-prompt\.md` itself/)
})

test('gate policy: skill selects exactly one proof form', () => {
  const body = skill()
  assert.match(body, /exactly one of `proofCommands` or `proofStages`/, 'select exactly one proof form')
  assert.match(body, /`proofCommands: \[\]` when no shell proofs apply/, 'allow an empty serial proof plan')
  assert.match(body, /`proofStages` is a non-empty array of non-empty stages containing non-blank command strings/, 'require a non-empty plan and stages')
})

test('gate policy: skill selects full proofs from touched pillars and paths', () => {
  const body = skill()
  assert.match(body, /full checks and tests for every pillar touched/, 'select full pillar checks and tests')
  assert.match(body, /additional path-specific verification[^.]*project-required times/, 'retain path-specific verification timing')
  assert.match(body, /do not omit a required proof to enable parallel execution/i, 'do not omit required proofs')
  assert.match(body, /never infer commands or pillars/, 'leave selection to the orchestrator')
})

test('gate policy: skill limits concurrency to verified independent proofs', () => {
  const body = skill()
  assert.match(body, /Only put documented or verified independent commands in the same stage/, 'require evidence of independence only for shared stages')
  assert.match(body, /dependent commands in different stages/, 'separate dependent commands')
  assert.match(body, /unknown independence[^.]*serial/, 'keep unknown independence serial')
})

test('gate policy: skill permits single-command stages for dependent commands', () => {
  assert.match(skill(), /A serial chain of dependent commands can use single-command stages[^.]*failed prerequisite/, 'permit stages for a serial dependency chain')
})

test('gate policy: skill keeps every proof serial when the tool only supports proofCommands', () => {
  assert.match(skill(), /only supports `proofCommands`[^.]*all required proofs serially[^.]*even when[^.]*independen/, 'keep all required proofs serial regardless of independence')
})

test('gate policy: skill starts the next stage only after every current command passes', () => {
  assert.match(skill(), /next stage starts only after every command in the current stage passes/, 'require a successful stage barrier')
})

test('gate policy: skill puts prerequisites in earlier stages', () => {
  assert.match(skill(), /prerequisites in earlier stages/, 'order prerequisites before dependent commands')
})

test('gate policy: skill preserves explicit worker settings for every pillar', () => {
  const body = skill()
  assert.match(body, /For any pillar[^.]*never prepend `VITEST_MAX_WORKERS=1` or an equivalent/, 'do not inject a single worker')
  assert.match(body, /respect explicit project, user and CI worker settings/, 'respect explicit worker settings')
  assert.match(body, /do not change the runner environment/, 'leave the runner environment unchanged')
})

test('gate policy: skill prohibits single-worker command-line flags for every pillar', () => {
  assert.match(skill(), /Never add single-worker command-line flags to proofs for any pillar\./, 'do not add single-worker command-line flags')
})

test('gate policy: skill prohibits single-worker environment variables for every pillar', () => {
  assert.match(skill(), /Never add single-worker environment variables to proofs for any pillar\./, 'do not add single-worker environment variables')
})

test('gate policy: manual fallback runs the same required proofs serially', () => {
  const body = read('skills/subagent-driven-development/manual-pipeline.md')
  const section = body.slice(body.indexOf('## Wave Gate'), body.indexOf('## Handling Implementer Status'))
  assert.match(section, /manual fallback[^.]*serial/, 'keep the fallback serial')
  assert.match(section, /same required proofs[^.]*worker settings/, 'retain proof selection and worker settings')
})

test('gate policy: plugin README describes both proof forms and their results', () => {
  const body = pluginReadme()
  assert.match(body, /exactly one of `proofCommands` or `proofStages`/, 'document mutually exclusive proof forms')
  assert.match(body, /`proofCommands`[^.]*serial[^.]*normal failure/, 'document legacy serial failure behaviour')
  assert.match(body, /`proofStages`[^.]*non-empty[^.]*non-empty[^.]*non-blank/, 'document stage validation')
  assert.match(body, /results[^.]*declared order/, 'document ordered results')
  assert.match(body, /wait[^.]*started[^.]*later stages[^.]*fail/, 'document peer draining and skipped stages')
  assert.match(body, /`proofTimeoutSeconds`[^.]*once more/, 'document per-command timeout retry')
  assert.match(body, /proofStages[\s\S]*check-alpha[\s\S]*check-beta/, 'provide a generic staged example')
})

test('gate policy: plugin README starts the next stage only after every current command passes', () => {
  assert.match(pluginReadme(), /next stage starts only after every command in the current stage passes/, 'require a successful stage barrier')
})

test('gate policy: plugin README puts prerequisites in earlier stages', () => {
  assert.match(pluginReadme(), /prerequisites in earlier stages/, 'order prerequisites before dependent commands')
})

test('gate policy: plugin README records staged attempted commands including failed launches in declared order', () => {
  assert.match(pluginReadme(), /In staged `proofStages` mode, `gate\.commands` contains only attempted commands, including commands that fail or fail to launch, in declared order\./, 'identify ordered staged results for attempted commands including failed launches')
})

test('gate policy: plugin README excludes skipped commands from results', () => {
  assert.match(pluginReadme(), /Skipped commands have no result\./, 'exclude skipped commands from results')
})

test('gate policy: plugin README distinguishes legacy synchronous launch exceptions', () => {
  assert.match(pluginReadme(), /In legacy `proofCommands` mode, a synchronous launch exception can reject the gate without a `gate\.commands` response\./, 'document legacy synchronous launch rejection')
})

test('gate policy: plugin README lists only unattributed paths in gate.unattributed', () => {
  assert.match(pluginReadme(), /`gate\.unattributed`[^.]*only unattributed paths/, 'distinguish paths from failed commands')
})
