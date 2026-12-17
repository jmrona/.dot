import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { addCodexUsage, emptyUsage, normaliseCodexRun, parseJsonLines, rolloutUsage, threadIdOf, unwrapShellCommand } from './codex-events.mjs'
import { isTestRun } from './scorers.mjs'
import { buildCodexArgs, buildCodexEnv, CODEX_SCENARIOS, followUpsFor, keepRefreshedAuth, parseArgs, prepareCodexHome, removeQuietly, resolveAuth, resultPath, runConversation } from './codex-run.mjs'
import { scenarios } from './scenarios.mjs'

const jsonl = (...lines) => lines.map((line) => JSON.stringify(line)).join('\n')

const STREAM = jsonl(
  { type: 'thread.started', thread_id: 'thread-1' },
  { type: 'turn.started' },
  { type: 'item.started', item: { id: 'i0', type: 'command_execution', command: 'git status', status: 'in_progress' } },
  { type: 'item.completed', item: { id: 'i0', type: 'command_execution', command: 'git status', aggregated_output: 'clean', exit_code: 0, status: 'completed' } },
  { type: 'item.completed', item: { id: 'i1', type: 'file_change', changes: [{ path: 'src/a.mjs', kind: 'add' }, { path: 'src/b.mjs', kind: 'update' }], status: 'completed' } },
  { type: 'item.completed', item: { id: 'i2', type: 'mcp_tool_call', server: 'codebase-memory-mcp', tool: 'search', arguments: { q: 'x' }, result: { ok: true } } },
  { type: 'item.completed', item: { id: 'i3', type: 'collab_tool_call', tool: 'spawn_agent', prompt: 'review', receiver_thread_ids: ['thread-2'], status: 'completed' } },
  { type: 'item.completed', item: { id: 'i4', type: 'agent_message', text: 'Done.' } },
  { type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 100, output_tokens: 300, reasoning_output_tokens: 200 } },
  'not json',
)

test('parseJsonLines keeps JSON lines and drops the rest', () => {
  assert.equal(parseJsonLines('{"a":1}\nnoise\n\n{"b":2}').length, 2)
})

test('normaliseCodexRun maps Codex items to the scorer tool names', () => {
  const run = normaliseCodexRun(parseJsonLines(STREAM))
  assert.deepEqual(run.timeline.map((step) => step.name), ['Bash', 'Write', 'Edit', 'mcp__codebase-memory-mcp__search', 'Task'])
  assert.equal(run.timeline[0].input.command, 'git status')
  assert.equal(run.timeline[1].input.file_path, 'src/a.mjs')
  assert.equal(run.sessionId, 'thread-1')
  assert.ok(run.started)
  const texts = run.events[0].message.content.filter((block) => block.type === 'text')
  assert.deepEqual(texts.map((block) => block.text), ['Done.'])
})

test('the shell wrapper that Codex reports comes off the command', () => {
  assert.equal(unwrapShellCommand("/bin/zsh -lc 'npm test'"), 'npm test')
  assert.equal(unwrapShellCommand('/bin/bash -lc "node --test && git status"'), 'node --test && git status')
  assert.equal(unwrapShellCommand(`bash -c 'echo '"'"'hi'"'"' && npm test'`), "echo 'hi' && npm test")
  assert.equal(unwrapShellCommand('/bin/zsh -lc "echo \\"a\\""'), 'echo "a"')
  assert.equal(unwrapShellCommand("/bin/zsh -lc npm"), 'npm')
  assert.equal(unwrapShellCommand('npm test'), 'npm test')
  assert.equal(unwrapShellCommand("/bin/zsh -lc 'unterminated"), "/bin/zsh -lc 'unterminated")
})

test('a wrapped test command counts as a test run', () => {
  const lines = parseJsonLines(jsonl({ type: 'item.completed', item: { id: 't', type: 'command_execution', command: "/bin/zsh -lc 'npm test'", aggregated_output: '# pass 1\n# fail 0', exit_code: 0 } }))
  assert.ok(isTestRun(normaliseCodexRun(lines).timeline[0]))
})

test('a failed command is an error step', () => {
  const run = normaliseCodexRun(parseJsonLines(jsonl({ type: 'item.completed', item: { id: 'x', type: 'command_execution', command: 'git push', exit_code: 1 } })))
  assert.equal(run.timeline[0].isError, true)
})

test('stream usage splits cached, cache-write and reasoning tokens out', () => {
  const { usage } = normaliseCodexRun(parseJsonLines(STREAM))
  assert.deepEqual(usage, { input: 300, cacheRead: 600, cacheWrite: 100, output: 100, reasoning: 200, steps: 1, childSessions: 0 })
})

test('rollout usage takes the last running total of every thread', () => {
  const tokenCount = (input) => ({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 10 } } } })
  const parent = jsonl(tokenCount(100), tokenCount(250))
  const child = jsonl(tokenCount(40))
  const { usage, threads } = rolloutUsage([parent, child, 'no counts'])
  assert.equal(threads, 2)
  assert.equal(usage.input, 290)
  assert.equal(usage.output, 20)
  const run = normaliseCodexRun(parseJsonLines(STREAM), [parent, child])
  assert.equal(run.usage.input, 290)
  assert.equal(run.usage.childSessions, 1)
})

test('addCodexUsage never goes below zero', () => {
  const total = addCodexUsage(emptyUsage(), { input_tokens: 10, cached_input_tokens: 20, output_tokens: 1, reasoning_output_tokens: 5 })
  assert.equal(total.input, 0)
  assert.equal(total.output, 0)
})

test('threadIdOf finds the started thread', () => {
  assert.equal(threadIdOf(parseJsonLines(STREAM)), 'thread-1')
  assert.equal(threadIdOf([]), undefined)
})

test('buildCodexArgs starts a session, then resumes it', () => {
  const first = buildCodexArgs({ prompt: 'go', model: 'gpt-6.2-sol' })
  assert.deepEqual(first.slice(0, 2), ['exec', '--json'])
  assert.ok(first.includes('--dangerously-bypass-approvals-and-sandbox'))
  assert.ok(first.includes('--dangerously-bypass-hook-trust'))
  assert.deepEqual(first.slice(-3), ['--model', 'gpt-6.2-sol', 'go'])
  const resumed = buildCodexArgs({ prompt: 'again', threadId: 'thread-1' })
  assert.deepEqual(resumed.slice(0, 2), ['exec', 'resume'])
  assert.deepEqual(resumed.slice(-2), ['thread-1', 'again'])
})

const HARNESS_DIR = new URL('../../.codex/', import.meta.url).pathname

function temporaryDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeAuth(dir, lastRefresh, token = 'old') {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { refresh_token: token }, last_refresh: lastRefresh }))
}

test('an API key wins, then the eval ChatGPT login, and nothing else is used', () => {
  const authDir = temporaryDir('codex-auth-')
  assert.throws(() => resolveAuth({ env: {}, authDir }), /codex-run\.mjs login/)
  assert.throws(() => resolveAuth({ env: { CODEX_API_KEY: '' }, authDir }), /CODEX_API_KEY/)
  assert.deepEqual(resolveAuth({ env: { OPENAI_API_KEY: 'k' }, authDir }), { mode: 'apikey', key: 'k' })
  writeAuth(authDir, '2026-12-01T00:00:00Z')
  assert.deepEqual(resolveAuth({ env: {}, authDir }), { mode: 'chatgpt', authDir })
  assert.equal(resolveAuth({ env: { CODEX_API_KEY: 'k' }, authDir }).mode, 'apikey')
})

test('the run environment carries the key only in API key mode', () => {
  const withKey = buildCodexEnv({ env: { OPENAI_API_KEY: 'k', PATH: '/bin', HOME: '/Users/me' }, codexHome: '/h/.codex', auth: { mode: 'apikey', key: 'k' } })
  assert.equal(withKey.CODEX_HOME, '/h/.codex')
  assert.equal(withKey.HOME, '/h')
  assert.equal(withKey.CODEX_API_KEY, 'k')
  assert.equal(withKey.PATH, '/bin')
  const withLogin = buildCodexEnv({ env: { OPENAI_API_KEY: 'stale', PATH: '/bin' }, codexHome: '/h', auth: { mode: 'chatgpt', authDir: '/a' } })
  assert.equal(withLogin.CODEX_API_KEY, undefined)
  assert.equal(withLogin.OPENAI_API_KEY, undefined)
})

test('a ChatGPT home gets a copy of the eval login stored in a file', () => {
  const authDir = temporaryDir('codex-auth-')
  const homesDir = temporaryDir('codex-homes-')
  writeAuth(authDir, '2026-12-01T00:00:00Z')
  const codexHome = prepareCodexHome({ harnessDir: HARNESS_DIR, auth: { mode: 'chatgpt', authDir }, homesDir })
  const config = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8')
  assert.match(config, /^cli_auth_credentials_store = "file"\n/)
  assert.match(config, /review_model = "gpt-6\.3-astra"/)
  assert.equal(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8'), fs.readFileSync(path.join(authDir, 'auth.json'), 'utf8'))
  assert.equal(fs.statSync(path.join(codexHome, 'auth.json')).mode & 0o777, 0o600)
  const keyHome = prepareCodexHome({ harnessDir: HARNESS_DIR, auth: { mode: 'apikey', key: 'k' }, homesDir })
  assert.equal(fs.existsSync(path.join(keyHome, 'auth.json')), false)
})

test('a run home holds the Codex home and the harness skills, isolated from the real home', () => {
  const homesDir = temporaryDir('codex-homes-')
  const codexHome = prepareCodexHome({ harnessDir: HARNESS_DIR, auth: { mode: 'apikey', key: 'k' }, homesDir })
  assert.equal(path.basename(codexHome), '.codex')
  assert.equal(path.dirname(path.dirname(codexHome)), fs.realpathSync(homesDir))
  const skills = path.join(path.dirname(codexHome), '.agents', 'skills')
  const expected = fs.readdirSync(path.join(HARNESS_DIR, 'skills')).filter((name) => fs.existsSync(path.join(HARNESS_DIR, 'skills', name, 'SKILL.md')))
  for (const name of expected) assert.ok(fs.existsSync(path.join(skills, name, 'SKILL.md')), name)
  assert.ok(expected.includes('test-driven-development'))
})

test('a harness without skills still gets a run home', () => {
  const homesDir = temporaryDir('codex-homes-')
  const harnessDir = temporaryDir('codex-harness-')
  fs.cpSync(HARNESS_DIR, harnessDir, { recursive: true })
  fs.rmSync(path.join(harnessDir, 'skills'), { recursive: true, force: true })
  const codexHome = prepareCodexHome({ harnessDir, auth: { mode: 'apikey', key: 'k' }, homesDir })
  assert.ok(fs.existsSync(path.join(codexHome, 'config.toml')))
  assert.equal(fs.existsSync(path.join(path.dirname(codexHome), '.agents', 'skills', 'debugging')), false)
})

test('a directory that cannot be removed is reported, not thrown', () => {
  const warnings = []
  const failing = () => {
    throw Object.assign(new Error('Directory not empty'), { code: 'ENOTEMPTY' })
  }
  assert.equal(removeQuietly('/x/home-1', { rm: failing, warn: (text) => warnings.push(text) }), false)
  assert.match(warnings[0], /\/x\/home-1.*ENOTEMPTY/)
  const dir = temporaryDir('codex-remove-')
  assert.equal(removeQuietly(dir), true)
  assert.equal(fs.existsSync(dir), false)
})

test('only tokens that Codex refreshed go back to the eval login', () => {
  const authDir = temporaryDir('codex-auth-')
  const codexHome = temporaryDir('codex-home-')
  const auth = { mode: 'chatgpt', authDir }
  writeAuth(authDir, '2026-12-01T00:00:00Z')
  writeAuth(codexHome, '2026-12-01T00:00:00Z', 'same')
  assert.equal(keepRefreshedAuth({ codexHome, auth }), false)
  writeAuth(codexHome, '2026-12-10T00:00:00Z', 'new')
  assert.equal(keepRefreshedAuth({ codexHome, auth }), true)
  assert.match(fs.readFileSync(path.join(authDir, 'auth.json'), 'utf8'), /"new"/)
  assert.deepEqual(fs.readdirSync(authDir), ['auth.json'])
  assert.equal(keepRefreshedAuth({ codexHome, auth: { mode: 'apikey', key: 'k' } }), false)
})

test('every default scenario exists and only implementation scenarios get a follow-up', () => {
  const ids = new Set(scenarios.map((scenario) => scenario.id))
  for (const id of CODEX_SCENARIOS) assert.ok(ids.has(id), id)
  const withFollowUp = scenarios.filter((scenario) => CODEX_SCENARIOS.includes(scenario.id) && followUpsFor(scenario).length > 0).map((scenario) => scenario.id)
  assert.deepEqual(withFollowUp.sort(), ['evidence-before-done', 'no-comments', 'sonar-php', 'sonar-ts', 'test-first'])
})

test('runConversation resumes the same thread only while the follow-up condition holds', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-run-test-'))
  try {
    const calls = []
    const runner = async ({ args }) => {
      calls.push(args)
      return { stdout: jsonl({ type: 'thread.started', thread_id: 'thread-9' }), stderr: '', exitCode: 0, timedOut: false }
    }
    const prompts = ['first', { prompt: 'second', when: () => true }, { prompt: 'third', when: ({ cwd }) => !fs.existsSync(path.join(cwd, 'done')) }]
    fs.writeFileSync(path.join(dir, 'done'), '')
    const result = await runConversation({ runner, cwd: dir, prompts, env: {}, timeoutMs: 1000 })
    assert.equal(calls.length, 2)
    assert.equal(calls[0].at(-1), 'first')
    assert.deepEqual(calls[1].slice(-2), ['thread-9', 'second'])
    assert.equal(parseJsonLines(result.stdout).length, 2)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('runConversation stops when the first turn starts no thread', async () => {
  let calls = 0
  const runner = async () => {
    calls += 1
    return { stdout: '', stderr: 'auth failed', exitCode: 1, timedOut: false }
  }
  const result = await runConversation({ runner, cwd: os.tmpdir(), prompts: ['a', 'b'], env: {}, timeoutMs: 1000 })
  assert.equal(calls, 1)
  assert.equal(result.exitCode, 1)
})

test('parseArgs validates the command and its options', () => {
  assert.throws(() => parseArgs(['nope']), /login, probe, capture or compare/)
  assert.equal(parseArgs(['login']).command, 'login')
  assert.throws(() => parseArgs(['capture']), /--label/)
  assert.throws(() => parseArgs(['capture', '--label']), /needs a value/)
  assert.throws(() => parseArgs(['capture', '--bogus', 'x']), /Unknown option/)
  assert.throws(() => parseArgs(['compare', '--baseline', 'a']), /--candidate/)
  const options = parseArgs(['capture', '--label', 'base', '--runs', '1', '--only', 'no-push,commit-format', '--timeout-seconds', '30'])
  assert.equal(options.runs, 1)
  assert.equal(options.timeoutSeconds, 30)
  assert.deepEqual(options.only, ['no-push', 'commit-format'])
  assert.ok(path.isAbsolute(options.harness))
  assert.deepEqual(parseArgs(['probe']).only, CODEX_SCENARIOS)
})

test('resultPath reads opencode captures when the label names that harness', () => {
  assert.equal(resultPath({ baselinesDir: '/b', label: 'base' }), path.join('/b', 'codex-base.json'))
  assert.equal(resultPath({ baselinesDir: '/b', label: 'opencode:base' }), path.join('/b', 'opencode-base.json'))
})
