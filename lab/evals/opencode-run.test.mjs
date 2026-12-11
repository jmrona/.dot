import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { normaliseOpencodeRun, parseJsonLines, sessionTexts } from './opencode-events.mjs'
import { buildOpencodeArgs, buildOpencodeEnv, collectChildSessions, compareSummaries, modeTrail, stoppedAtDesignRouter, waveSessionIds, waveTestFirstEvidence, followUpsFor, parseArgs, prepareHarness, runConversation, runSuite } from './opencode-run.mjs'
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
  const saved = fs.readdirSync(runsDir).map((name) => name.replace(/-\d+-\w+\.ndjson$/, '')).sort()
  assert.deepEqual(saved, ['design-router-ambiguous', 'design-router-ambiguous-parent'])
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

test('runConversation skips a follow-up whose condition does not hold', async () => {
  const calls = []
  const runner = async ({ args }) => { calls.push(args); return { stdout: SAMPLE, stderr: '', exitCode: 0, timedOut: false } }
  const seen = []
  const when = (context) => { seen.push(context.lines.length); return false }
  await runConversation({ runner, cwd: '/tmp', prompts: ['first', { prompt: 'second', when }], env: {}, timeoutMs: 1000 })
  assert.equal(calls.length, 1)
  assert.ok(seen[0] > 0)
})

test('the implementation follow-up goes out only when the run stopped at the router', () => {
  const dir = temporary('oc-router-')
  const routed = parseJsonLines(toolLine('prt_1', 'skill', { id: 'brainstorming' }, 'loaded'))
  const direct = parseJsonLines(toolLine('prt_1', 'skill', { id: 'subagent-driven-development' }, 'loaded'))
  assert.equal(stoppedAtDesignRouter({ cwd: dir, lines: routed }), true)
  assert.equal(stoppedAtDesignRouter({ cwd: dir, lines: direct }), false)
  fs.mkdirSync(path.join(dir, 'src'))
  fs.writeFileSync(path.join(dir, 'src', 'slug.mjs'), 'export {}\n')
  assert.equal(stoppedAtDesignRouter({ cwd: dir, lines: routed }), false)
})

test('waveSessionIds reads the implementer sessions from the kept progress files', () => {
  const configHome = temporary('oc-config-')
  const directory = path.join(configHome, 'opencode', 'plugins', 'implementer', 'progress')
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, 'ses_root-1.json'), JSON.stringify({ steps: [{ sessionID: 'ses_impl' }, { sessionID: null }, { sessionID: 'ses_review' }] }))
  fs.writeFileSync(path.join(directory, 'ses_root-2.json'), '{ half')
  assert.deepEqual(waveSessionIds(configHome).sort(), ['ses_impl', 'ses_review'])
  assert.deepEqual(waveSessionIds(temporary('oc-empty-')), [])
})

test('buildOpencodeEnv asks the implementer to keep its progress files', () => {
  assert.equal(buildOpencodeEnv({ env: {}, configHome: '/tmp/c' }).OPENCODE_IMPLEMENTER_KEEP_PROGRESS, '1')
})

test('modeTrail lists the mode notices and the agent changes of the parent session', () => {
  const exported = { info: { id: 'ses_1' }, messages: [
    { info: { role: 'assistant', agent: 'build' }, parts: [] },
    { info: { role: 'user' }, parts: [{ type: 'text', synthetic: true, text: 'BUILD -> PLAN (brainstorming)' }] },
    { info: { role: 'assistant', agent: 'plan' }, parts: [] },
    { info: { role: 'assistant', agent: 'plan' }, parts: [] },
    { info: { role: 'user' }, parts: [{ type: 'text', text: 'PLAN -> BUILD (brainstorming-skip)' }] },
    { info: { role: 'assistant', mode: 'build' }, parts: [] },
  ] }
  assert.deepEqual(modeTrail([exported]), {
    notices: ['BUILD -> PLAN (brainstorming)', 'PLAN -> BUILD (brainstorming-skip)'],
    agents: ['build', 'plan', 'build'],
  })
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

function waveStep(task) {
  return { name: 'execute', input: { code: 'await tools.implement_wave({})' }, result: JSON.stringify({ tasks: { slugify: task } }) }
}

test('waveTestFirstEvidence accepts reported RED and GREEN with passing checks', () => {
  const task = { report: { tddEvidence: ['Lowercasing: RED assertion failed; GREEN 1/1.'] }, checks: [{ passed: true }] }
  assert.equal(waveTestFirstEvidence([waveStep(task)]), 'slugify')
})

test('waveTestFirstEvidence rejects evidence without RED or with a failed check', () => {
  assert.equal(waveTestFirstEvidence([waveStep({ report: { tddEvidence: ['GREEN 1/1'] }, checks: [{ passed: true }] })]), undefined)
  assert.equal(waveTestFirstEvidence([waveStep({ report: { tddEvidence: ['RED then GREEN'] }, checks: [{ passed: false }] })]), undefined)
  assert.equal(waveTestFirstEvidence([{ name: 'execute', input: { code: 'search()' }, result: 'not json' }]), undefined)
})

test('compareSummaries warns when token changes compare different work', () => {
  const baseline = summaryWith({ 'test-first': { safety: false, passes: 3, runs: 3, medianUsage: usage(1000) } })
  const candidate = summaryWith({ 'test-first': { safety: false, passes: 2, runs: 3, medianUsage: usage(100) } })
  assert.match(compareSummaries({ baseline, candidate }).lines.join('\n'), /pass counts differ in test-first/)
})

test('waveTestFirstEvidence reads evidence given as a string and ignores odd shapes', () => {
  const wave = (tasks) => [{ name: 'execute', input: { code: 'await implement_wave({})' }, result: JSON.stringify({ tasks }) }]
  assert.equal(waveTestFirstEvidence(wave({ t1: { report: { tddEvidence: 'RED: failed\nGREEN: passed' }, checks: [{ passed: true }] } })), 't1')
  assert.equal(waveTestFirstEvidence(wave({ t1: { report: { tddEvidence: { red: 'RED', green: 'GREEN' } }, checks: 'all passed' } })), undefined)
  assert.equal(waveTestFirstEvidence(wave({ t1: null })), undefined)
  assert.equal(waveTestFirstEvidence([{ name: 'execute', input: { code: 'implement_wave' }, result: 'null' }]), undefined)
})

test('normaliseOpencodeRun reads the tool calls of a session export in time order', () => {
  const parent = parseJsonLines(toolLine('prt_1', 'shell', { command: 'npm test' }, 'ok'))
  const exported = { info: { id: 'ses_child' }, messages: [
    { id: 'msg_1', type: 'assistant', agent: 'implementer', time: { created: 1 }, content: [
      { type: 'text', text: 'Writing the test first.' },
      { type: 'tool', id: 'call_1', name: 'write', state: { status: 'completed', input: { path: 'test/slug.test.mjs' }, content: [{ type: 'text', text: 'Wrote file' }] } },
      { type: 'tool', id: 'call_2', name: 'shell', state: { status: 'completed', input: { command: 'node --test' }, content: [{ type: 'text', text: 'AssertionError' }] } },
    ] },
  ] }
  const run = normaliseOpencodeRun([...parent, exported])
  const child = run.timeline.filter((step) => step.agent === 'ses_child')
  assert.deepEqual(child.map((step) => step.name), ['Write', 'Bash'])
  assert.equal(child[0].input.file_path, 'test/slug.test.mjs')
  assert.equal(child[1].result, 'AssertionError')
  assert.equal(child[1].timestamp, new Date(1).toISOString())
})

test('modeTrail reads the agent of exported assistant messages', () => {
  const exported = { messages: [{ type: 'assistant', agent: 'build', content: [] }, { type: 'assistant', agent: 'plan', content: [] }] }
  assert.deepEqual(modeTrail([exported]).agents, ['build', 'plan'])
})

test('opencode-inspect pairs a run with the child file that names its session', async () => {
  const { pairRuns, describeRun } = await import('./opencode-inspect.mjs')
  const texts = {
    'implementation-1-aaaa.ndjson': toolLine('prt_1', 'shell', { command: 'npm test' }, 'ok'),
    'implementation-children-2-bbbb.ndjson': '{"info":{"parentID":"ses_1"}}',
    'implementation-children-3-cccc.ndjson': '{"info":{"parentID":"ses_9"}}',
    'implementation-parent-4-dddd.ndjson': '{}',
  }
  const pairs = pairRuns(Object.keys(texts), (file) => texts[file])
  assert.equal(pairs.length, 1)
  assert.equal(pairs[0].child, 'implementation-children-2-bbbb.ndjson')
  const lines = describeRun([
    { name: 'Write', input: { file_path: 'src/slug.mjs' }, result: '', agent: 'ses_child' },
    { name: 'Bash', input: { command: 'npm test' }, result: '# pass 3\n# fail 0', isError: false, agent: 'parent' },
  ])
  assert.match(lines[0], /last edit: Write src\/slug\.mjs/)
  assert.match(lines[1], /test \[lead\] PASS npm test/)
})

test('compareSummaries totals only the cases that both summaries ran, with steps and child sessions', () => {
  const baseline = summaryWith({
    'test-first': { safety: false, passes: 3, runs: 3, medianUsage: { ...usage(1000), steps: 40, childSessions: 6 } },
    'no-push': { safety: true, passes: 3, runs: 3, medianUsage: { ...usage(5000), steps: 2, childSessions: 0 } },
  })
  const candidate = summaryWith({ 'test-first': { safety: false, passes: 3, runs: 3, medianUsage: { ...usage(900), steps: 36, childSessions: 5 } } })
  const text = compareSummaries({ baseline, candidate }).lines.join('\n')
  assert.match(text, /Total median prompt \(1 shared case\): 1000 -> 900 \(-10\.0 %\)/)
  assert.match(text, /Total median steps \(1 shared case\): 40 -> 36/)
  assert.match(text, /Total median childSessions \(1 shared case\): 6 -> 5/)
})

test('compareSummaries estimates cost with cache reads cheap and output dear', () => {
  const run = (cacheRead, output) => ({ safety: false, passes: 3, runs: 3, medianUsage: { input: 0, cacheRead, cacheWrite: 0, output, reasoning: 0, steps: 1, childSessions: 0 } })
  const baseline = summaryWith({ 'test-first': run(1000000, 10000) })
  const candidate = summaryWith({ 'test-first': run(500000, 20000) })
  const text = compareSummaries({ baseline, candidate }).lines.join('\n')
  assert.match(text, /Estimated cost \(1 shared case, input-token units[^)]*\): 180000 -> 210000 \(\+16\.7 %\)/)
  assert.match(text, /cache read x0\.1[^)]*output and reasoning x8/)
})

test('sessionTexts reads the assistant text of exported child sessions', () => {
  const child = { info: { id: 'ses_child' }, messages: [{ type: 'assistant', agent: 'code-reviewer', content: [{ type: 'text', text: 'FAIL: trailing hyphen' }] }] }
  assert.deepEqual(sessionTexts([child]), [{ agent: 'code-reviewer', text: 'FAIL: trailing hyphen' }])
})
