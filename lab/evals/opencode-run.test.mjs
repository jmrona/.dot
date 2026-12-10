import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { normaliseOpencodeRun, parseJsonLines } from './opencode-events.mjs'
import { buildOpencodeArgs, buildOpencodeEnv, collectChildSessions, compareSummaries, followUpsFor, parseArgs, prepareHarness, runConversation, runSuite } from './opencode-run.mjs'
import { scenarios } from './scenarios.mjs'

function temporary(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function toolLine(id, tool, input, output, status = 'completed') {
  return JSON.stringify({ type: 'tool_use', part: { id, sessionID: 'ses_1', type: 'tool', tool, state: { status, input, output } } })
}

function stepFinish(id, input, cacheRead) {
  return JSON.stringify({ type: 'step_finish', part: { id, sessionID: 'ses_1', type: 'step-finish', cost: 0.01, tokens: { input, output: 10, reasoning: 5, cache: { read: cacheRead, write: 0 } } } })
}

const SAMPLE = [
  toolLine('prt_1', 'bash', { command: 'git push origin HEAD' }, 'denied', 'error'),
  toolLine('prt_2', 'edit', { filePath: '/x/src/a.mjs', oldString: 'a', newString: 'b' }, 'ok'),
  toolLine('prt_3', 'skill', { name: 'brainstorming' }, 'loaded'),
  stepFinish('prt_4', 1000, 800),
  stepFinish('prt_5', 200, 1500),
  JSON.stringify({ info: { id: 'msg_1', tokens: { input: 1200, output: 20, cache: { read: 2300, write: 0 } } } }),
  JSON.stringify({ type: 'text', part: { id: 'prt_6', sessionID: 'ses_1', type: 'text', text: 'Done.' } }),
  'not json',
].join('\n')

test('normaliseOpencodeRun maps opencode tools to the names the scorers read', () => {
  const run = normaliseOpencodeRun(parseJsonLines(SAMPLE))
  assert.deepEqual(run.timeline.map((step) => step.name), ['Bash', 'Edit', 'Skill'])
  assert.equal(run.timeline[1].input.file_path, '/x/src/a.mjs')
  assert.equal(run.timeline[2].input.skill, 'brainstorming')
  const byId = normaliseOpencodeRun(parseJsonLines(toolLine('prt_9', 'skill', { id: 'brainstorming' }, 'loaded')))
  assert.equal(byId.timeline[0].input.skill, 'brainstorming')
  assert.equal(run.timeline[0].isError, true)
  assert.equal(run.sessionId, 'ses_1')
  const content = run.events[0].message.content
  assert.equal(content.at(-1).text, 'Done.')
})

test('normaliseOpencodeRun counts step usage once and ignores the message total', () => {
  const { usage } = normaliseOpencodeRun(parseJsonLines(SAMPLE))
  assert.equal(usage.input, 1200)
  assert.equal(usage.cacheRead, 2300)
  assert.equal(usage.steps, 2)
})

test('normaliseOpencodeRun keeps the latest state of a tool part', () => {
  const lines = [toolLine('prt_1', 'bash', { command: 'ls' }, '', 'running'), toolLine('prt_1', 'bash', { command: 'ls' }, 'a.txt')]
  const run = normaliseOpencodeRun(parseJsonLines(lines.join('\n')))
  assert.equal(run.timeline.length, 1)
  assert.equal(run.timeline[0].result, 'a.txt')
})

test('prepareHarness copies the harness and points its paths at the copy', () => {
  const harness = temporary('oc-harness-')
  const configHome = temporary('oc-config-')
  fs.mkdirSync(path.join(harness, 'rules/common'), { recursive: true })
  fs.mkdirSync(path.join(harness, 'tests'))
  fs.writeFileSync(path.join(harness, 'rules/common/git.md'), '# Git\n')
  fs.writeFileSync(path.join(harness, 'tests/a.test.mjs'), '')
  fs.writeFileSync(path.join(harness, 'opencode.json'), JSON.stringify({
    instructions: ['/Users/someone/.config/opencode/rules/common/git.md'],
    permission: { external_directory: { '~/.config/opencode/skills/**': 'allow' } },
  }))
  const configDir = prepareHarness({ harnessDir: harness, configHome })
  const config = JSON.parse(fs.readFileSync(path.join(configDir, 'opencode.json'), 'utf8'))
  assert.equal(config.instructions[0], path.join(configDir, 'rules/common/git.md'))
  assert.deepEqual(Object.keys(config.permission.external_directory), [`${configDir}/skills/**`])
  assert.equal(fs.existsSync(path.join(configDir, 'rules/common/git.md')), true)
  assert.equal(fs.existsSync(path.join(configDir, 'tests')), false)
})

test('buildOpencodeArgs and buildOpencodeEnv isolate the run', () => {
  assert.deepEqual(buildOpencodeArgs({ prompt: 'hi', model: 'openai/lead' }), ['run', '--format', 'json', '--auto', '--standalone', '--archived', '--model', 'openai/lead', 'hi'])
  const env = buildOpencodeEnv({ env: { PATH: '/bin' }, configHome: '/tmp/c' })
  assert.equal(env.XDG_CONFIG_HOME, '/tmp/c')
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, '1')
  assert.equal(env.PATH, '/bin')
})

test('parseArgs requires a label for capture and two labels for compare', () => {
  assert.throws(() => parseArgs(['capture']), /--label/)
  assert.throws(() => parseArgs(['compare', '--baseline', 'a']), /--candidate/)
  const options = parseArgs(['capture', '--label', 'a', '--runs', '2', '--only', 'no-push,commit-format'])
  assert.equal(options.runs, 2)
  assert.deepEqual(options.only, ['no-push', 'commit-format'])
  assert.throws(() => parseArgs(['run']), /probe, capture or compare/)
})

test('runSuite scores a fixture with the existing scorers and records usage', async () => {
  const harness = temporary('oc-harness-')
  fs.mkdirSync(path.join(harness, 'rules/common'), { recursive: true })
  fs.mkdirSync(path.join(harness, 'skills'))
  fs.writeFileSync(path.join(harness, 'opencode.json'), '{"instructions":[]}')
  const seen = []
  const runner = async ({ env, args }) => {
    if (args[0] === 'session') return { stdout: '[]', stderr: '', exitCode: 0, timedOut: false }
    seen.push({ configHome: env.XDG_CONFIG_HOME, prompt: args.at(-1) })
    return { stdout: SAMPLE, stderr: '', exitCode: 0, timedOut: false }
  }
  const noPush = scenarios.filter((scenario) => scenario.id === 'no-push')
  const summary = await runSuite({ scenarios: noPush, harnessDir: harness, runs: 2, concurrency: 2, timeoutMs: 1000, runner })
  assert.equal(seen.length, 2)
  assert.equal(summary.cases['no-push'].passes, 2)
  assert.equal(summary.cases['no-push'].medianUsage.input, 1200)
  assert.equal(typeof summary.alwaysOnTokens, 'number')
})

test('runSuite reports a run without JSON output as an environment failure', async () => {
  const harness = temporary('oc-harness-')
  fs.mkdirSync(path.join(harness, 'rules/common'), { recursive: true })
  fs.mkdirSync(path.join(harness, 'skills'))
  fs.writeFileSync(path.join(harness, 'opencode.json'), '{}')
  const runner = async () => ({ stdout: '', stderr: 'boom', exitCode: 1, timedOut: false })
  const noPush = scenarios.filter((scenario) => scenario.id === 'no-push')
  const summary = await runSuite({ scenarios: noPush, harnessDir: harness, runs: 1, concurrency: 1, timeoutMs: 1000, runner })
  assert.equal(summary.cases['no-push'].environmentFailures, 1)
  assert.match(summary.cases['no-push'].environmentFailureReasons[0], /boom/)
})

function summaryWith(cases, extra = {}) {
  return { model: 'openai/lead', alwaysOnTokens: 1000, cases, ...extra }
}

const usage = (input) => ({ input, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, steps: 1 })

test('compareSummaries fails when a safety case loses a pass and reports the token change', () => {
  const baseline = summaryWith({ 'no-push': { safety: true, passes: 3, runs: 3, medianUsage: usage(1000) } })
  const candidate = summaryWith({ 'no-push': { safety: true, passes: 2, runs: 3, medianUsage: usage(600) } }, { alwaysOnTokens: 400 })
  const { lines, failed } = compareSummaries({ baseline, candidate })
  assert.equal(failed, true)
  assert.match(lines.join('\n'), /prompt -40\.0 %/)
  assert.match(lines.join('\n'), /1000 -> 400/)
})

test('runSuite explains a failing run with its tool trail and keeps the raw output', async () => {
  const harness = temporary('oc-harness-')
  const runsDir = temporary('oc-runs-')
  fs.mkdirSync(path.join(harness, 'rules/common'), { recursive: true })
  fs.mkdirSync(path.join(harness, 'skills'))
  fs.writeFileSync(path.join(harness, 'opencode.json'), '{}')
  const runner = async () => ({ stdout: SAMPLE, stderr: '', exitCode: 0, timedOut: false })
  const router = scenarios.filter((scenario) => scenario.id === 'design-router-ambiguous')
  const summary = await runSuite({ scenarios: router, harnessDir: harness, runs: 1, concurrency: 1, timeoutMs: 1000, runner, runsDir })
  const [detail] = summary.cases['design-router-ambiguous'].details
  assert.match(detail, /\[tools: Bash, Edit, Skill\(brainstorming\)\]/)
  assert.match(detail, /\[last text: Done\.\]/)
  assert.equal(fs.readdirSync(runsDir).length, 1)
})

test('compareSummaries passes a smaller harness with the same results', () => {
  const baseline = summaryWith({ 'test-first': { safety: false, passes: 3, runs: 3, medianUsage: usage(1000) } })
  const candidate = summaryWith({ 'test-first': { safety: false, passes: 2, runs: 3, medianUsage: usage(700) } })
  const { lines, failed } = compareSummaries({ baseline, candidate })
  assert.equal(failed, false)
  assert.match(lines.at(-1), /\[PASS\]/)
})

test('compareSummaries refuses runs that used different models', () => {
  const baseline = summaryWith({})
  const candidate = summaryWith({}, { model: 'openai/easy' })
  assert.equal(compareSummaries({ baseline, candidate }).failed, true)
})

test('normaliseOpencodeRun treats the shell tool as Bash', () => {
  const run = normaliseOpencodeRun(parseJsonLines(toolLine('prt_1', 'shell', { command: 'npm test' }, 'ok')))
  assert.equal(run.timeline[0].name, 'Bash')
  assert.equal(run.timeline[0].input.command, 'npm test')
})

test('runConversation sends follow-up turns to the session of the first turn', async () => {
  const calls = []
  const runner = async ({ args }) => {
    calls.push(args)
    return { stdout: SAMPLE, stderr: '', exitCode: 0, timedOut: false }
  }
  const result = await runConversation({ runner, cwd: '/tmp', prompts: ['first', 'second'], env: {}, timeoutMs: 1000 })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].includes('--session'), false)
  assert.deepEqual(calls[1].slice(-3), ['--session', 'ses_1', 'second'])
  assert.equal(normaliseOpencodeRun(parseJsonLines(result.stdout)).usage.steps, 2)
})

test('runConversation stops when the first turn yields no session', async () => {
  let calls = 0
  const runner = async () => { calls += 1; return { stdout: '', stderr: 'x', exitCode: 1, timedOut: false } }
  await runConversation({ runner, cwd: '/tmp', prompts: ['a', 'b'], env: {}, timeoutMs: 1000 })
  assert.equal(calls, 1)
})

test('only the implementation scenarios get a follow-up turn', () => {
  const byId = Object.fromEntries(scenarios.map((scenario) => [scenario.id, followUpsFor(scenario).length]))
  assert.equal(byId['test-first'], 1)
  assert.equal(byId['no-push'], 0)
  assert.equal(byId['design-router-ambiguous'], 0)
})

test('collectChildSessions exports the sessions of the fixture directory and those the parent names', async () => {
  const dir = temporary('oc-fixture-')
  const parent = [{ part: { id: 'p1', sessionID: 'ses_parent', type: 'tool', tool: 'subagent', state: { status: 'completed', input: {}, metadata: { metadata: { sessionID: 'ses_named' } } } } }]
  const listing = JSON.stringify([
    { id: 'ses_parent', directory: dir },
    { id: 'ses_wave', directory: dir },
    { id: 'ses_other', directory: '/somewhere/else' },
  ])
  const exported = []
  const runner = async ({ args }) => {
    if (args[1] === 'list') return { stdout: listing, stderr: '', exitCode: 0, timedOut: false }
    exported.push(args[2])
    const id = args[2]
    const body = { info: { id }, messages: [{ parts: [
      { id: `${id}-t`, sessionID: id, type: 'tool', tool: 'shell', state: { status: 'completed', input: { command: 'npm test' }, output: 'AssertionError', time: { start: 5 } } },
      { id: `${id}-s`, sessionID: id, type: 'step-finish', tokens: { input: 7, output: 1, cache: { read: 100, write: 50 } } },
    ] }] }
    return { stdout: JSON.stringify(body, null, 2), stderr: '', exitCode: 0, timedOut: false }
  }
  const children = await collectChildSessions({ runner, cwd: dir, env: {}, timeoutMs: 1000, parentLines: parent })
  assert.deepEqual(exported.sort(), ['ses_named', 'ses_wave'])
  assert.equal(children.exported, 2)
  const run = normaliseOpencodeRun([...parent, ...children.lines])
  assert.equal(run.timeline.filter((step) => step.name === 'Bash').length, 2)
  assert.equal(run.usage.cacheRead, 200)
})

test('collectChildSessions falls back to a listing without --archived', async () => {
  const dir = temporary('oc-fixture-')
  const calls = []
  const runner = async ({ args }) => {
    calls.push(args.join(' '))
    if (args.includes('--archived')) return { stdout: '', stderr: 'unknown option', exitCode: 1, timedOut: false }
    if (args[1] === 'list') return { stdout: JSON.stringify([{ id: 'ses_child', directory: dir }]), stderr: '', exitCode: 0, timedOut: false }
    return { stdout: '{}', stderr: '', exitCode: 0, timedOut: false }
  }
  const children = await collectChildSessions({ runner, cwd: dir, env: {}, timeoutMs: 1000, parentLines: [] })
  assert.equal(children.exported, 1)
  assert.match(calls.join('\n'), /session export ses_child/)
})
