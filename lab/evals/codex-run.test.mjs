import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { addCodexUsage, emptyUsage, normaliseCodexRun, parseJsonLines, rolloutUsage, threadIdOf } from './codex-events.mjs'
import { apiKeyFrom, buildCodexArgs, buildCodexEnv, CODEX_SCENARIOS, followUpsFor, parseArgs, resultPath, runConversation } from './codex-run.mjs'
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

test('the API key comes from the environment, never from the ChatGPT login', () => {
  assert.throws(() => apiKeyFrom({}), /CODEX_API_KEY/)
  assert.equal(apiKeyFrom({ OPENAI_API_KEY: 'k' }), 'k')
  const env = buildCodexEnv({ env: { CODEX_API_KEY: 'k', PATH: '/bin' }, codexHome: '/h' })
  assert.equal(env.CODEX_HOME, '/h')
  assert.equal(env.CODEX_API_KEY, 'k')
  assert.equal(env.PATH, '/bin')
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
  assert.throws(() => parseArgs(['nope']), /probe, capture or compare/)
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
