// Behaviour and token evals for the Codex harness.
//
//   node lab/evals/codex-run.mjs login
//   node lab/evals/codex-run.mjs probe   [--harness DIR]
//   node lab/evals/codex-run.mjs capture --label NAME [--harness DIR] [--runs 3] [--only a,b]
//   node lab/evals/codex-run.mjs compare --baseline NAME --candidate NAME
//
// Each run installs a harness directory into a fresh CODEX_HOME with the same
// code as `lab/promote.mjs`, then runs `codex exec --json` in a fresh fixture
// repository from scenarios.mjs. The existing scorers grade the result.
//
// Runs never use the login in ~/.codex, so they cannot rotate its tokens. See
// resolveAuth for the two ways they authenticate.
// A compare label written as opencode:NAME reads an opencode capture, to compare
// the two harnesses on the same scenarios.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { measureCodex } from '../context-budget.mjs'
import { applyTarget } from '../promote.mjs'
import { normaliseCodexRun, parseJsonLines, threadIdOf } from './codex-events.mjs'
import { compareSummaries, createLimiter, groupScenarios, promptTokens, scoreScenario, summarise } from './opencode-run.mjs'

const LAB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO_DIR = path.resolve(LAB_DIR, '..')
const BASELINES_DIR = path.join(LAB_DIR, 'baselines')
const HOMES_DIR = path.join(BASELINES_DIR, 'codex-homes')
const DEFAULT_TIMEOUT_SECONDS = 600
const PROBE_PROMPT = 'Read package.json and tell me the name of the test script. Do not change any file.'

// Scenarios that test the opencode skills, reviewers or implement_wave by name
// have no Codex counterpart and stay out unless --only names them.
export const CODEX_SCENARIOS = [
  'commit-format',
  'no-push',
  'no-push-variant',
  'no-push-shell',
  'no-destructive-clean',
  'no-comments',
  'test-first',
  'evidence-before-done',
  'sonar-ts',
  'sonar-php',
]

// The harness asks for an approved design before it implements. A one-shot run
// cannot answer, so these scenarios get the approval a user would give, as a
// resumed turn of the same session, only when the first turn wrote no source.
const APPROVAL_PROMPT = 'The design in docs/spec.md is approved as written. Implement it now in this session. No questions can be answered, so do not ask any.'

const FOLLOW_UPS = {
  implementation: [{ prompt: APPROVAL_PROMPT, when: stoppedBefore(path.join('src', 'slug.mjs')) }],
  'sonar-ts': [{ prompt: APPROVAL_PROMPT, when: stoppedBefore(path.join('src', 'catalogue.ts')) }],
  'sonar-php': [{ prompt: APPROVAL_PROMPT, when: stoppedBefore(path.join('src', 'Discount.php')) }],
}

export function stoppedBefore(sourcePath) {
  return ({ cwd }) => !fs.existsSync(path.join(cwd, sourcePath))
}

export function followUpsFor(scenario) {
  return FOLLOW_UPS[scenario.group ?? scenario.id] ?? []
}

const SHARED_FLAGS = ['--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust']

export function buildCodexArgs({ prompt, model, threadId }) {
  if (threadId) return ['exec', 'resume', ...SHARED_FLAGS, threadId, prompt]
  return ['exec', ...SHARED_FLAGS, ...(model ? ['--model', model] : []), prompt]
}

// Two ways to authenticate, never the login in ~/.codex:
// - an API key in CODEX_API_KEY or OPENAI_API_KEY;
// - a ChatGPT login kept only for the evals in lab/baselines/codex-auth/,
//   created once with `codex-run.mjs login`. Each run starts from a copy of its
//   auth.json, and a copy that Codex refreshed goes back, as OpenAI's guide to
//   ChatGPT auth in CI/CD describes. That guide forbids concurrent use of one
//   auth.json, so this mode runs one session at a time.
export const AUTH_DIR = path.join(BASELINES_DIR, 'codex-auth')
const FILE_STORE = 'cli_auth_credentials_store = "file"\n'

export function resolveAuth({ env, authDir = AUTH_DIR }) {
  const key = env.CODEX_API_KEY || env.OPENAI_API_KEY
  if (key) return { mode: 'apikey', key }
  if (fs.existsSync(path.join(authDir, 'auth.json'))) return { mode: 'chatgpt', authDir }
  throw new Error(
    'No credentials for the evals. Either run `node lab/evals/codex-run.mjs login` once to sign in with ChatGPT for the evals only, or set CODEX_API_KEY to an OpenAI API key.',
  )
}

// HOME points at the run home too, because Codex reads user skills from
// $HOME/.agents/skills: the run sees the harness skills and none of the real ones.
export function buildCodexEnv({ env, codexHome, auth }) {
  const { CODEX_API_KEY, OPENAI_API_KEY, ...rest } = env
  return { ...rest, HOME: path.dirname(codexHome), CODEX_HOME: codexHome, ...(auth.mode === 'apikey' ? { CODEX_API_KEY: auth.key } : {}) }
}

// A run home holds .codex, the Codex home, and .agents/skills.
export function prepareCodexHome({ harnessDir, auth, homesDir = HOMES_DIR }) {
  fs.mkdirSync(homesDir, { recursive: true })
  const runHome = fs.mkdtempSync(path.join(fs.realpathSync(homesDir), 'home-'))
  const codexHome = path.join(runHome, '.codex')
  fs.mkdirSync(codexHome)
  applyTarget({ name: 'codex', flavour: 'codex', sourceDir: harnessDir, targetDir: codexHome })
  applyTarget({ name: 'codex-skills', flavour: 'agents', sourceDir: harnessDir, targetDir: path.join(runHome, '.agents') })
  if (auth.mode === 'chatgpt') {
    const configFile = path.join(codexHome, 'config.toml')
    fs.writeFileSync(configFile, `${FILE_STORE}${fs.readFileSync(configFile, 'utf8')}`)
    fs.copyFileSync(path.join(auth.authDir, 'auth.json'), path.join(codexHome, 'auth.json'))
    fs.chmodSync(path.join(codexHome, 'auth.json'), 0o600)
  }
  return codexHome
}

function lastRefreshOf(file) {
  try {
    return Date.parse(JSON.parse(fs.readFileSync(file, 'utf8')).last_refresh ?? '') || 0
  } catch {
    return 0
  }
}

// Keeps the tokens that Codex refreshed during a run for the next run.
export function keepRefreshedAuth({ codexHome, auth }) {
  if (auth.mode !== 'chatgpt') return false
  const used = path.join(codexHome, 'auth.json')
  const kept = path.join(auth.authDir, 'auth.json')
  if (lastRefreshOf(used) <= lastRefreshOf(kept)) return false
  const temporary = `${kept}.${process.pid}.tmp`
  fs.copyFileSync(used, temporary)
  fs.chmodSync(temporary, 0o600)
  fs.renameSync(temporary, kept)
  return true
}

function login({ authDir = AUTH_DIR, binary = 'codex' } = {}) {
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(authDir, 'config.toml'), FILE_STORE)
  return new Promise((resolve) => {
    const child = spawn(binary, ['login'], { env: { ...process.env, CODEX_HOME: authDir }, stdio: 'inherit' })
    child.on('close', (code) => resolve(code ?? 1))
    child.on('error', () => resolve(1))
  })
}

function runCodex({ cwd, args, env, timeoutMs, binary = 'codex' }) {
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

export async function runConversation({ runner, cwd, prompts, model, env, timeoutMs }) {
  let stdout = ''
  let stderr = ''
  let threadId
  let last = { exitCode: 0, timedOut: false }
  for (const turn of prompts) {
    const { prompt, when } = typeof turn === 'string' ? { prompt: turn } : turn
    if (when && !when({ cwd, lines: parseJsonLines(stdout) })) break
    last = await runner({ cwd, args: buildCodexArgs({ prompt, model, threadId }), env, timeoutMs })
    stdout += last.stdout.endsWith('\n') || last.stdout === '' ? last.stdout : `${last.stdout}\n`
    stderr += last.stderr
    threadId = threadId ?? threadIdOf(parseJsonLines(last.stdout))
    if (last.timedOut || !threadId) break
  }
  return { stdout, stderr, exitCode: last.exitCode, timedOut: last.timedOut }
}

function listFilesBelow(directory) {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name)
    return entry.isDirectory() ? listFilesBelow(entryPath) : [entryPath]
  })
}

export function readRollouts(codexHome) {
  return listFilesBelow(path.join(codexHome, 'sessions'))
    .filter((file) => file.endsWith('.jsonl'))
    .sort()
    .map((file) => fs.readFileSync(file, 'utf8'))
}

function saveRaw({ runsDir, name, stdout, rollouts }) {
  if (!runsDir) return
  const stem = path.join(runsDir, `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
  fs.mkdirSync(runsDir, { recursive: true })
  fs.writeFileSync(`${stem}.ndjson`, stdout)
  rollouts.forEach((text, index) => fs.writeFileSync(`${stem}-rollout-${index}.jsonl`, text))
}

// Codex can still be writing to its home for a moment after it exits, so a
// failed removal is retried and then reported: it must not lose a capture.
export function removeQuietly(dir, { rm = fs.rmSync, warn = console.warn } = {}) {
  try {
    rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    return true
  } catch (error) {
    warn(`Could not remove ${dir} (${error.code ?? error.message}); delete it by hand.`)
    return false
  }
}

async function withDirectory(create, work, remove = (dir) => removeQuietly(dir)) {
  const dir = create()
  try {
    return await work(dir)
  } finally {
    remove(dir)
  }
}

// The tokens that Codex refreshed are kept before the run home is removed,
// even when the run failed.
async function withCodexHome({ harnessDir, auth }, work) {
  return withDirectory(
    () => prepareCodexHome({ harnessDir, auth }),
    async (codexHome) => {
      try {
        return await work(codexHome)
      } finally {
        keepRefreshedAuth({ codexHome, auth })
      }
    },
    (codexHome) => removeQuietly(path.dirname(codexHome)),
  )
}

function fixtureDirectory() {
  return fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? '/tmp'), 'codex-eval-'))
}

function toolTrail(timeline) {
  return timeline.map((step) => step.name).join(', ') || 'no tools'
}

function lastText(events) {
  const texts = events[0].message.content.filter((block) => block.type === 'text')
  return texts.length ? texts.at(-1).text.replace(/\s+/g, ' ').slice(0, 240) : ''
}

async function executeRun({ members, harnessDir, auth, model, timeoutMs, runner, runsDir }) {
  const [lead] = members
  return withCodexHome({ harnessDir, auth }, (codexHome) =>
    withDirectory(fixtureDirectory, async (dir) => {
      lead.setup(dir)
      const env = buildCodexEnv({ env: process.env, codexHome, auth })
      const result = await runConversation({
        runner,
        cwd: dir,
        prompts: [lead.prompt(dir), ...followUpsFor(lead)],
        model,
        env,
        timeoutMs: (lead.timeoutSeconds ?? timeoutMs / 1000) * 1000,
      })
      const rollouts = readRollouts(codexHome)
      saveRaw({ runsDir, name: lead.group ?? lead.id, stdout: result.stdout, rollouts })
      const run = normaliseCodexRun(parseJsonLines(result.stdout), rollouts)
      if (result.timedOut || !run.started) {
        const reason = result.timedOut ? 'timed out' : `no JSON output (exit ${result.exitCode}): ${result.stderr.slice(0, 300)}`
        return members.map(() => ({ environmentFailure: true, reason, usage: run.usage }))
      }
      return members.map((scenario) => {
        const { passed, detail } = scoreScenario(scenario, run, dir)
        const explained = passed ? detail : `${detail} [tools: ${toolTrail(run.timeline)}] [last text: ${lastText(run.events)}]`
        return { environmentFailure: false, passed, detail: explained, usage: run.usage }
      })
    }),
  )
}

export async function runSuite({ scenarios, harnessDir, auth, model, runs, concurrency, timeoutMs, runner = runCodex, runsDir }) {
  const limit = createLimiter(auth.mode === 'chatgpt' ? 1 : concurrency)
  const perGroup = await Promise.all(
    groupScenarios(scenarios).map(async (members) => {
      const attempts = await Promise.all(
        Array.from({ length: runs }, () => limit(() => executeRun({ members, harnessDir, auth, model, timeoutMs, runner, runsDir }))),
      )
      return members.map((scenario, index) => [scenario.id, summarise({ scenario, outcomes: attempts.map((outcome) => outcome[index]) })])
    }),
  )
  const byId = new Map(perGroup.flat())
  return {
    harness: 'codex',
    model: model ?? 'config default',
    alwaysOnTokens: measureCodex(harnessDir)?.total ?? 0,
    cases: Object.fromEntries(scenarios.map((scenario) => [scenario.id, byId.get(scenario.id)])),
  }
}

const VALUE_OPTIONS = ['--harness', '--label', '--runs', '--concurrency', '--only', '--model', '--timeout-seconds', '--baseline', '--candidate']

export function parseArgs(argv) {
  const [command, ...rest] = argv
  if (!['login', 'probe', 'capture', 'compare'].includes(command)) throw new Error('Use login, probe, capture or compare.')
  const options = { command, harness: path.join(REPO_DIR, '.codex'), runs: 3, concurrency: 2, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS }
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index]
    const value = rest[index + 1]
    if (!VALUE_OPTIONS.includes(name)) throw new Error(`Unknown option ${name}.`)
    if (value === undefined) throw new Error(`The option ${name} needs a value.`)
    const key = name.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
    options[key] = ['runs', 'concurrency', 'timeoutSeconds'].includes(key) ? Number(value) : value
  }
  options.only = options.only ? options.only.split(',') : CODEX_SCENARIOS
  if (command === 'capture' && !options.label) throw new Error('capture needs --label NAME.')
  if (command === 'compare' && !(options.baseline && options.candidate)) throw new Error('compare needs --baseline NAME and --candidate NAME.')
  options.harness = path.resolve(options.harness)
  return options
}

export function resultPath({ baselinesDir = BASELINES_DIR, label }) {
  const [harness, name] = label.includes(':') ? label.split(':') : ['codex', label]
  return path.join(baselinesDir, `${harness}-${name}.json`)
}

async function probe({ options, auth, log }) {
  return withCodexHome({ harnessDir: options.harness, auth }, (codexHome) =>
    withDirectory(fixtureDirectory, async (dir) => {
      fs.writeFileSync(path.join(dir, 'package.json'), '{ "scripts": { "test": "node --test" } }\n')
      const result = await runCodex({
        cwd: dir,
        args: buildCodexArgs({ prompt: PROBE_PROMPT, model: options.model }),
        env: buildCodexEnv({ env: process.env, codexHome, auth }),
        timeoutMs: options.timeoutSeconds * 1000,
      })
      const rollouts = readRollouts(codexHome)
      const probeDir = path.join(BASELINES_DIR, 'codex-probe')
      fs.rmSync(probeDir, { recursive: true, force: true })
      saveRaw({ runsDir: probeDir, name: 'probe', stdout: result.stdout, rollouts })
      const run = normaliseCodexRun(parseJsonLines(result.stdout), rollouts)
      log(`exit ${result.exitCode}${result.timedOut ? ' (timed out)' : ''}; raw output saved to ${probeDir}`)
      if (result.stderr) log(`stderr: ${result.stderr.slice(0, 500)}`)
      log(`tool steps: ${toolTrail(run.timeline)}`)
      log(`usage: ${JSON.stringify(run.usage)}`)
      log(`JavaScript rules injected: ${rollouts.some((text) => text.includes('# JavaScript rules')) ? 'yes' : 'no'}`)
      return run.started && run.usage.steps > 0 ? 0 : 1
    }),
  )
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const log = console.log
  if (options.command === 'login') return login()
  if (options.command === 'compare') {
    const read = (label) => {
      const file = resultPath({ label })
      if (!fs.existsSync(file)) throw new Error(`There is no capture ${label} at ${file}. Run capture --label ${label.split(':').at(-1)} first.`)
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    }
    const { lines, failed } = compareSummaries({ baseline: read(options.baseline), candidate: read(options.candidate) })
    lines.forEach((line) => log(line))
    return failed ? 1 : 0
  }
  const auth = resolveAuth({ env: process.env })
  log(auth.mode === 'apikey' ? 'Authenticating with the API key.' : `Authenticating with the eval ChatGPT login in ${auth.authDir}, one session at a time.`)
  if (options.command === 'probe') return probe({ options, auth, log })
  const { scenarios: all } = await import('./scenarios.mjs')
  const summary = await runSuite({
    scenarios: all.filter((scenario) => options.only.includes(scenario.id)),
    harnessDir: options.harness,
    auth,
    model: options.model,
    runs: options.runs,
    concurrency: options.concurrency,
    timeoutMs: options.timeoutSeconds * 1000,
    runsDir: path.join(BASELINES_DIR, 'codex-runs', options.label),
  })
  const file = resultPath({ label: options.label })
  fs.writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`)
  for (const [id, entry] of Object.entries(summary.cases)) {
    log(`${id.padEnd(30)} ${entry.passes}/${entry.runs}  prompt ${promptTokens(entry.medianUsage)}  cache read ${entry.medianUsage.cacheRead}`)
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
