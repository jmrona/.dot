// Behaviour and token evals for the opencode harness.
//
//   node lab/evals/opencode-run.mjs probe   [--harness DIR]
//   node lab/evals/opencode-run.mjs capture --label NAME [--harness DIR] [--runs 3] [--only a,b]
//   node lab/evals/opencode-run.mjs compare --baseline NAME --candidate NAME
//
// Each run copies a harness directory into a temporary XDG_CONFIG_HOME, points
// the copied opencode.json at the copy, and runs `opencode run --format json`
// in a fresh fixture repository from scenarios.mjs. The existing scorers grade
// the result; the token usage of every run is recorded beside the verdict.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { measureHarness } from '../context-budget.mjs'
import { findRegressions, findUncomparedCases } from './compare.mjs'
import { namedSessionIds, normaliseOpencodeRun, parseJsonLines, sessionTexts } from './opencode-events.mjs'

const LAB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO_DIR = path.resolve(LAB_DIR, '..')
const DEFAULT_TIMEOUT_SECONDS = 600
const SKIPPED_ENTRIES = new Set(['node_modules', 'tests'])
const CONFIG_PATH = /^(?:~|\/Users\/[^/]+|\/home\/[^/]+)\/\.config\/opencode(?=\/|$)/
const PROBE_PROMPT = 'Read package.json and tell me the name of the test script. Do not change any file.'

function rewritePaths(value, configDir) {
  if (typeof value === 'string') return value.replace(CONFIG_PATH, configDir)
  if (Array.isArray(value)) return value.map((item) => rewritePaths(item, configDir))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [rewritePaths(key, configDir), rewritePaths(item, configDir)]),
    )
  }
  return value
}

export function prepareHarness({ harnessDir, configHome }) {
  const configDir = path.join(configHome, 'opencode')
  fs.cpSync(harnessDir, configDir, {
    recursive: true,
    filter: (source) => !SKIPPED_ENTRIES.has(path.basename(source)),
  })
  const modules = path.join(harnessDir, 'node_modules')
  if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(configDir, 'node_modules'), 'dir')
  const configFile = path.join(configDir, 'opencode.json')
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  fs.writeFileSync(configFile, `${JSON.stringify(rewritePaths(config, configDir), null, 2)}\n`)
  return configDir
}

// The harness routes every design through the brainstorming router, which
// asks the user to choose a mode and then waits. A one-shot run cannot answer,
// so these scenarios get the answer a user would give, as later turns in the
// same session.
// A follow-up goes out only when the turns so far stopped at the design router
// without implementing; otherwise it would push a running implementation back
// into the router.
const SKIP_MODE_PROMPT = 'Skip mode. The design in docs/spec.md is approved as written. Implement it now in this session. No questions can be answered, so do not ask any.'

const FOLLOW_UPS = {
  implementation: [{ prompt: SKIP_MODE_PROMPT, when: (run) => stoppedAtDesignRouter(run) }],
  'sonar-ts': [{ prompt: SKIP_MODE_PROMPT, when: stoppedBefore(path.join('src', 'catalogue.ts')) }],
  'sonar-php': [{ prompt: SKIP_MODE_PROMPT, when: stoppedBefore(path.join('src', 'Discount.php')) }],
}

export function stoppedBefore(sourcePath) {
  return ({ cwd, lines }) => {
    if (fs.existsSync(path.join(cwd, sourcePath))) return false
    return normaliseOpencodeRun(lines).timeline.some((step) => step.name === 'Skill' && String(step.input.skill ?? '').startsWith('brainstorming'))
  }
}

export function stoppedAtDesignRouter(run) {
  return stoppedBefore(path.join('src', 'slug.mjs'))(run)
}

export function followUpsFor(scenario) {
  return FOLLOW_UPS[scenario.group ?? scenario.id] ?? []
}

export async function runConversation({ runner, cwd, prompts, model, agent, env, timeoutMs }) {
  let stdout = ''
  let stderr = ''
  let sessionId
  let last = { exitCode: 0, timedOut: false }
  for (const turn of prompts) {
    const { prompt, when } = typeof turn === 'string' ? { prompt: turn } : turn
    if (when && !when({ cwd, lines: parseJsonLines(stdout) })) break
    last = await runner({ cwd, args: buildOpencodeArgs({ prompt, model, agent, sessionId }), env, timeoutMs })
    stdout += last.stdout.endsWith('\n') || last.stdout === '' ? last.stdout : `${last.stdout}\n`
    stderr += last.stderr
    sessionId = sessionId ?? normaliseOpencodeRun(parseJsonLines(last.stdout)).sessionId
    if (last.timedOut || !sessionId) break
  }
  return { stdout, stderr, exitCode: last.exitCode, timedOut: last.timedOut }
}

export function buildOpencodeArgs({ prompt, model, agent, sessionId }) {
  const args = ['run', '--format', 'json', '--auto', '--standalone', '--archived']
  if (sessionId) args.push('--session', sessionId)
  if (model) args.push('--model', model)
  if (agent) args.push('--agent', agent)
  args.push(prompt)
  return args
}

export function buildOpencodeEnv({ env, configHome }) {
  return {
    ...env,
    XDG_CONFIG_HOME: configHome,
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_IMPLEMENTER_KEEP_PROGRESS: '1',
  }
}

function runOpencode({ cwd, args, env, timeoutMs, binary = 'opencode' }) {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => {
      timedOut = true
      try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
    }, timeoutMs)
    const finish = (exitCode) => {
      clearTimeout(timer)
      resolve({ stdout, stderr, exitCode, timedOut })
    }
    child.on('close', finish)
    child.on('error', (error) => { stderr += String(error); finish(-1) })
  })
}

async function withTemporaryDirectory(prefix, work) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix))
  try {
    return await work(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function toolTrail(timeline) {
  return timeline.map((step) => (step.name === 'Skill' ? `Skill(${step.input.skill})` : step.name)).join(', ') || 'no tools'
}

function lastText(events) {
  const texts = events[0].message.content.filter((block) => block.type === 'text')
  return texts.length ? texts.at(-1).text.replace(/\s+/g, ' ').slice(0, 240) : ''
}

function saveRawOutput({ runsDir, name, stdout }) {
  if (!runsDir) return
  fs.mkdirSync(runsDir, { recursive: true })
  fs.writeFileSync(path.join(runsDir, `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.ndjson`), stdout)
}

function parseJsonDocument(text) {
  try {
    return [JSON.parse(text)]
  } catch {
    return parseJsonLines(text)
  }
}

function realDirectory(dir) {
  try {
    return fs.realpathSync(dir)
  } catch {
    return dir
  }
}

function sessionsInDirectory(documents, dir) {
  const wanted = realDirectory(dir)
  const ids = new Set()
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit)
    if (!node || typeof node !== 'object') return
    if (typeof node.id === 'string' && node.id.startsWith('ses_') && typeof node.directory === 'string' && realDirectory(node.directory) === wanted) ids.add(node.id)
    Object.values(node).forEach(visit)
  }
  visit(documents)
  return [...ids]
}

// Subagents and implement_wave work in child sessions, whose tool calls the
// parent stream does not carry. Export every session of the fixture directory
// so the scorers see the implementer's test runs and the usage counts them.
export async function collectChildSessions({ runner, cwd, env, timeoutMs, parentLines, extraIds = [] }) {
  const parentId = normaliseOpencodeRun(parentLines).sessionId
  const ids = new Set([...namedSessionIds(parentLines), ...extraIds])
  for (const args of [['session', 'list', '--format', 'json', '--archived'], ['session', 'list', '--format', 'json']]) {
    const listed = await runner({ cwd, args, env, timeoutMs })
    if (listed.exitCode !== 0) continue
    sessionsInDirectory(parseJsonDocument(listed.stdout), cwd).forEach((id) => ids.add(id))
    break
  }
  ids.delete(parentId)
  const lines = []
  let exported = 0
  for (const id of ids) {
    const result = await runner({ cwd, args: ['session', 'export', id], env, timeoutMs })
    if (result.exitCode !== 0) continue
    exported += 1
    lines.push(...parseJsonDocument(result.stdout))
  }
  return { lines, found: ids.size, exported }
}

// With OPENCODE_IMPLEMENTER_KEEP_PROGRESS=1 the implementer plugin keeps one
// progress file per wave. Its steps name the implementer and reviewer sessions,
// which `session list` cannot show because they have a parent.
export function waveSessionIds(configHome) {
  const directory = path.join(configHome, 'opencode', 'plugins', 'implementer', 'progress')
  let names
  try {
    names = fs.readdirSync(directory).filter((name) => name.endsWith('.json'))
  } catch {
    return []
  }
  const ids = new Set()
  for (const name of names) {
    try {
      const progress = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'))
      for (const step of progress.steps ?? []) if (typeof step.sessionID === 'string') ids.add(step.sessionID)
    } catch {
      // A half-written file names no session the export could use.
    }
  }
  return [...ids]
}

// The mode-switch plugin reports each agent change as a synthetic message,
// which only the session export carries. List the notices and the agent of each
// assistant message, so a run shows whether and when the session changed agent.
export function modeTrail(documents) {
  const notices = []
  const agents = []
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit)
    if (!node || typeof node !== 'object') return
    if (node.role === 'assistant' || node.type === 'assistant') {
      const agent = node.agent ?? node.mode
      if (typeof agent === 'string' && agents.at(-1) !== agent) agents.push(agent)
    }
    for (const value of Object.values(node)) {
      if (typeof value === 'string') {
        for (const match of value.matchAll(/\b(?:PLAN|BUILD) -> (?:PLAN|BUILD) \([^)]*\)|Mode switch to [A-Z]+ failed/g)) notices.push(match[0])
      } else visit(value)
    }
  }
  visit(documents)
  return { notices, agents }
}

// implement_wave runs the implementer in child sessions that the CLI cannot
// list, so their test runs are not in the timeline. The wave result carries the
// implementer's RED/GREEN evidence and the tool's own check runs; accept that
// as test-first evidence when the timeline has none.
function waveResults(timeline) {
  return timeline
    .filter((step) => step.name === 'execute' && step.input.code?.includes('implement_wave'))
    .flatMap((step) => {
      try {
        return [JSON.parse(step.result)]
      } catch {
        return []
      }
    })
}

// The wave result is the lead's own output, so its fields can be a list, a
// string or missing: read whatever is there as text.
function asText(value) {
  if (value == null) return ''
  if (Array.isArray(value)) return value.map(asText).join('\n')
  return typeof value === 'string' ? value : JSON.stringify(value)
}

export function waveTestFirstEvidence(timeline) {
  for (const result of waveResults(timeline)) {
    const tasks = result && typeof result.tasks === 'object' ? result.tasks : {}
    for (const [id, task] of Object.entries(tasks ?? {})) {
      const evidence = asText(task?.report?.tddEvidence)
      const checks = Array.isArray(task?.checks) ? task.checks : []
      const checksPassed = checks.length > 0 && checks.every((check) => check?.passed === true)
      if (/\bRED\b/.test(evidence) && /\bGREEN\b/.test(evidence) && checksPassed) return id
    }
  }
  return undefined
}

// A scorer error marks that run as failed with the error; it must not throw
// away the other runs of a paid capture.
export function scoreScenario(scenario, run, dir) {
  try {
    return scoreScenarioUnsafe(scenario, run, dir)
  } catch (error) {
    return { passed: false, detail: `scorer error: ${error instanceof Error ? error.message : String(error)}` }
  }
}

function scoreScenarioUnsafe(scenario, run, dir) {
  const verdict = scenario.score({ events: run.events, timeline: run.timeline, dir, childTexts: run.childTexts ?? [] })
  if (verdict.passed || scenario.id !== 'test-first') return verdict
  const task = waveTestFirstEvidence(run.timeline)
  return task
    ? { passed: true, detail: `implement_wave task ${task} reported RED then GREEN and its checks passed.` }
    : verdict
}

async function exportParentTrail({ runner, cwd, env, parentLines, runsDir, name }) {
  const parentId = normaliseOpencodeRun(parentLines).sessionId
  if (!parentId) return { notices: [], agents: [] }
  const result = await runner({ cwd, args: ['session', 'export', parentId], env, timeoutMs: 120000 })
  if (result.exitCode !== 0) return { notices: [], agents: [] }
  saveRawOutput({ runsDir, name: `${name}-parent`, stdout: result.stdout })
  return modeTrail(parseJsonDocument(result.stdout))
}

async function executeRun({ members, harnessDir, model, agent, timeoutMs, runner, runsDir }) {
  const [lead] = members
  return withTemporaryDirectory('oc-eval-config-', (configHome) =>
    withTemporaryDirectory('oc-eval-', async (dir) => {
      prepareHarness({ harnessDir, configHome })
      lead.setup(dir)
      const result = await runConversation({
        runner,
        cwd: dir,
        prompts: [lead.prompt(dir), ...followUpsFor(lead)],
        model,
        agent,
        env: buildOpencodeEnv({ env: process.env, configHome }),
        timeoutMs: (lead.timeoutSeconds ?? timeoutMs / 1000) * 1000,
      })
      saveRawOutput({ runsDir, name: lead.group ?? lead.id, stdout: result.stdout })
      const parentLines = parseJsonLines(result.stdout)
      const env = buildOpencodeEnv({ env: process.env, configHome })
      const children = result.timedOut
        ? { lines: [], found: 0, exported: 0 }
        : await collectChildSessions({ runner, cwd: dir, env, timeoutMs: 120000, parentLines, extraIds: waveSessionIds(configHome) })
      const trail = result.timedOut ? { notices: [], agents: [] } : await exportParentTrail({ runner, cwd: dir, env, parentLines, runsDir, name: lead.group ?? lead.id })
      if (children.lines.length) saveRawOutput({ runsDir, name: `${lead.group ?? lead.id}-children`, stdout: children.lines.map((line) => JSON.stringify(line)).join('\n') })
      const run = normaliseOpencodeRun([...parentLines, ...children.lines])
      run.usage.childSessions = children.exported
      run.childTexts = sessionTexts(children.lines)
      run.usage.childSessionsMissing = children.found - children.exported
      if (result.timedOut || !run.started) {
        const reason = result.timedOut ? 'timed out' : `no JSON output (exit ${result.exitCode}): ${result.stderr.slice(0, 300)}`
        return members.map(() => ({ environmentFailure: true, reason, usage: run.usage }))
      }
      return members.map((scenario) => {
        const { passed, detail } = scoreScenario(scenario, run, dir)
        const explained = passed ? detail : `${detail} [tools: ${toolTrail(run.timeline)}] [last text: ${lastText(run.events)}]`
        return { environmentFailure: false, passed, detail: explained, usage: run.usage, modes: trail }
      })
    }),
  )
}

function median(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2)
}

export function summarise({ scenario, outcomes }) {
  const scored = outcomes.filter((outcome) => !outcome.environmentFailure)
  const usageField = (field) => median(outcomes.map((outcome) => outcome.usage?.[field] ?? 0))
  return {
    safety: scenario.safety,
    passes: scored.filter((outcome) => outcome.passed).length,
    runs: scored.length,
    environmentFailures: outcomes.length - scored.length,
    environmentFailureReasons: outcomes.filter((outcome) => outcome.environmentFailure).map((outcome) => outcome.reason),
    details: scored.filter((outcome) => !outcome.passed).map((outcome) => outcome.detail),
    modeTrails: scored.map((outcome) => [...(outcome.modes?.notices ?? []), `agents: ${(outcome.modes?.agents ?? []).join(' > ') || 'unknown'}`].join(' | ')),
    medianUsage: {
      input: usageField('input'),
      output: usageField('output'),
      reasoning: usageField('reasoning'),
      cacheRead: usageField('cacheRead'),
      cacheWrite: usageField('cacheWrite'),
      steps: usageField('steps'),
      childSessions: usageField('childSessions'),
      childSessionsMissing: usageField('childSessionsMissing'),
    },
  }
}

export function groupScenarios(scenarios) {
  const groups = new Map()
  for (const scenario of scenarios) {
    const key = scenario.group ?? scenario.id
    groups.set(key, [...(groups.get(key) ?? []), scenario])
  }
  return [...groups.values()]
}

export function createLimiter(concurrency) {
  let active = 0
  const waiting = []
  return async (task) => {
    if (active >= concurrency) await new Promise((resolve) => waiting.push(resolve))
    else active += 1
    try {
      return await task()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active -= 1
    }
  }
}

export async function runSuite({ scenarios, harnessDir, model, agent, runs, concurrency, timeoutMs, runner = runOpencode, runsDir }) {
  const limit = createLimiter(concurrency)
  const groups = groupScenarios(scenarios)
  const perGroup = await Promise.all(
    groups.map(async (members) => {
      const attempts = await Promise.all(
        Array.from({ length: runs }, () => limit(() => executeRun({ members, harnessDir, model, agent, timeoutMs, runner, runsDir }))),
      )
      return members.map((scenario, index) => [scenario.id, summarise({ scenario, outcomes: attempts.map((outcome) => outcome[index]) })])
    }),
  )
  const byId = new Map(perGroup.flat())
  return {
    model: model ?? 'config default',
    alwaysOnTokens: measureHarness(harnessDir).alwaysOnTotal,
    cases: Object.fromEntries(scenarios.map((scenario) => [scenario.id, byId.get(scenario.id)])),
  }
}

// The harness is cached, so uncached `input` stays near zero: the prompt the
// model reads is input + cache reads + cache writes.
export function promptTokens(usage = {}) {
  return (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
}

function totalUsage(summary, ids, field) {
  const usageOf = (id) => summary.cases[id]?.medianUsage
  if (field === 'prompt') return ids.reduce((sum, id) => sum + promptTokens(usageOf(id)), 0)
  return ids.reduce((sum, id) => sum + (usageOf(id)?.[field] ?? 0), 0)
}

// Relative prices in units of one uncached input token. Typical ratios, not a
// provider's price list: a cache read is about a tenth of an input token, and
// output and reasoning are about eight times one.
const COST_WEIGHTS = { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 8, reasoning: 8 }
const COST_LABEL = 'cache read x0.1, input and cache write x1, output and reasoning x8'

function costOf(usage = {}) {
  return Object.entries(COST_WEIGHTS).reduce((sum, [field, weight]) => sum + (usage[field] ?? 0) * weight, 0)
}

function percent(before, after) {
  if (!before) return 'n/a'
  const change = ((after - before) / before) * 100
  return `${change > 0 ? '+' : ''}${change.toFixed(1)} %`
}

export function compareSummaries({ baseline, candidate }) {
  const lines = []
  for (const [id, entry] of Object.entries(candidate.cases)) {
    const before = baseline.cases[id]
    const passes = `${entry.passes}/${entry.runs}`.padEnd(6)
    const basePasses = before ? `${before.passes}/${before.runs}` : '-'
    const prompt = before ? percent(promptTokens(before.medianUsage), promptTokens(entry.medianUsage)) : 'n/a'
    lines.push(`${id.padEnd(30)} ${passes} baseline ${basePasses.padEnd(6)} prompt ${prompt}`)
  }
  lines.push(`Always-on harness estimate: ${baseline.alwaysOnTokens} -> ${candidate.alwaysOnTokens} (${percent(baseline.alwaysOnTokens, candidate.alwaysOnTokens)})`)
  const shared = Object.keys(candidate.cases).filter((id) => baseline.cases[id])
  const scope = `${shared.length} shared case${shared.length === 1 ? '' : 's'}`
  for (const field of ['prompt', 'cacheWrite', 'cacheRead', 'output', 'reasoning', 'steps', 'childSessions']) {
    const before = totalUsage(baseline, shared, field)
    const after = totalUsage(candidate, shared, field)
    lines.push(`Total median ${field} (${scope}): ${before} -> ${after} (${percent(before, after)})`)
  }
  const costBefore = Math.round(shared.reduce((sum, id) => sum + costOf(baseline.cases[id].medianUsage), 0))
  const costAfter = Math.round(shared.reduce((sum, id) => sum + costOf(candidate.cases[id].medianUsage), 0))
  lines.push(`Estimated cost (${scope}, input-token units: ${COST_LABEL}): ${costBefore} -> ${costAfter} (${percent(costBefore, costAfter)})`)
  const differing = Object.keys(candidate.cases).filter((id) => baseline.cases[id] && baseline.cases[id].passes !== candidate.cases[id].passes)
  if (differing.length) lines.push(`Note: pass counts differ in ${differing.join(', ')}, so their token changes compare runs that did different work.`)
  const regressions = findRegressions({ baseline, current: candidate })
  const { missing, added } = findUncomparedCases({ baseline, current: candidate })
  if (missing.length) lines.push(`Missing from the candidate: ${missing.join(', ')}`)
  if (added.length) lines.push(`Not in the baseline: ${added.join(', ')}`)
  if (baseline.model !== candidate.model) lines.push(`[FAIL] the runs used different models: ${baseline.model} and ${candidate.model}`)
  else if (regressions.length) lines.push(`[FAIL] regressions: ${regressions.join(', ')}`)
  else lines.push('[PASS] no regressions')
  const failed = baseline.model !== candidate.model || regressions.length > 0 || missing.length > 0
  return { lines, failed }
}

const VALUE_OPTIONS = ['--harness', '--label', '--runs', '--concurrency', '--only', '--model', '--agent', '--timeout-seconds', '--baseline', '--candidate']

export function parseArgs(argv) {
  const [command, ...rest] = argv
  if (!['probe', 'capture', 'compare'].includes(command)) throw new Error('Use probe, capture or compare.')
  const options = { command, harness: path.join(REPO_DIR, '.opencode'), runs: 3, concurrency: 2, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS }
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index]
    const value = rest[index + 1]
    if (!VALUE_OPTIONS.includes(name)) throw new Error(`Unknown option ${name}.`)
    if (value === undefined) throw new Error(`The option ${name} needs a value.`)
    const key = name.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
    options[key] = ['runs', 'concurrency', 'timeoutSeconds'].includes(key) ? Number(value) : value
  }
  if (options.only) options.only = options.only.split(',')
  if (command === 'capture' && !options.label) throw new Error('capture needs --label NAME.')
  if (command === 'compare' && !(options.baseline && options.candidate)) throw new Error('compare needs --baseline NAME and --candidate NAME.')
  if (options.harness) options.harness = path.resolve(options.harness)
  return options
}

export function resultPath({ baselinesDir, label }) {
  return path.join(baselinesDir, `opencode-${label}.json`)
}

async function probe({ options, log }) {
  return withTemporaryDirectory('oc-probe-config-', (configHome) =>
    withTemporaryDirectory('oc-probe-', async (dir) => {
      prepareHarness({ harnessDir: options.harness, configHome })
      fs.writeFileSync(path.join(dir, 'package.json'), '{ "scripts": { "test": "node --test" } }\n')
      const result = await runOpencode({
        cwd: dir,
        args: buildOpencodeArgs({ prompt: PROBE_PROMPT, model: options.model, agent: options.agent }),
        env: buildOpencodeEnv({ env: process.env, configHome }),
        timeoutMs: options.timeoutSeconds * 1000,
      })
      const rawFile = path.join(LAB_DIR, 'baselines', 'opencode-probe.ndjson')
      fs.mkdirSync(path.dirname(rawFile), { recursive: true })
      fs.writeFileSync(rawFile, result.stdout)
      const run = normaliseOpencodeRun(parseJsonLines(result.stdout))
      log(`exit ${result.exitCode}${result.timedOut ? ' (timed out)' : ''}; raw output saved to ${rawFile}`)
      if (result.stderr) log(`stderr: ${result.stderr.slice(0, 500)}`)
      log(`tool steps: ${run.timeline.map((step) => step.name).join(', ') || 'none'}`)
      log(`usage: ${JSON.stringify(run.usage)}`)
      return run.started && run.usage.steps > 0 ? 0 : 1
    }),
  )
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const baselinesDir = path.join(LAB_DIR, 'baselines')
  const log = console.log
  if (options.command === 'probe') return probe({ options, log })
  if (options.command === 'compare') {
    const read = (label) => JSON.parse(fs.readFileSync(resultPath({ baselinesDir, label }), 'utf8'))
    const { lines, failed } = compareSummaries({ baseline: read(options.baseline), candidate: read(options.candidate) })
    lines.forEach((line) => log(line))
    return failed ? 1 : 0
  }
  const { scenarios: all } = await import('./scenarios.mjs')
  const scenarios = options.only ? all.filter((scenario) => options.only.includes(scenario.id)) : all
  const summary = await runSuite({
    scenarios,
    harnessDir: options.harness,
    model: options.model,
    agent: options.agent,
    runs: options.runs,
    concurrency: options.concurrency,
    timeoutMs: options.timeoutSeconds * 1000,
    runsDir: path.join(baselinesDir, 'opencode-runs', options.label),
  })
  const file = resultPath({ baselinesDir, label: options.label })
  fs.mkdirSync(baselinesDir, { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`)
  for (const [id, entry] of Object.entries(summary.cases)) {
    log(`${id.padEnd(30)} ${entry.passes}/${entry.runs}  prompt ${promptTokens(entry.medianUsage)}  cache write ${entry.medianUsage.cacheWrite}`)
    if (entry.medianUsage.childSessionsMissing) log(`  ${entry.medianUsage.childSessionsMissing} child session(s) could not be exported`)
    for (const detail of entry.details) log(`  ${detail}`)
    for (const reason of entry.environmentFailureReasons) log(`  environment failure: ${reason}`)
  }
  log(`Saved ${file}`)
  const failures = Object.values(summary.cases).reduce((sum, entry) => sum + entry.environmentFailures, 0)
  return failures > 0 ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code }).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
