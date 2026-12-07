import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { OUTPUT_TAIL_LINES, runChecks, runGate, type GateInput } from './gate.ts'

let directory = ''
let scratch = ''
let baseSha = ''

type GateSettings = Pick<GateInput, 'directory' | 'baseSha' | 'proofTimeoutSeconds' | 'attributablePaths'>

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim()
}

function gateSettings(): GateSettings {
  return { directory, baseSha, proofTimeoutSeconds: 5, attributablePaths: [] }
}

function input(overrides: Partial<GateSettings & { readonly proofCommands: readonly string[] }> = {}): GateInput {
  return { ...gateSettings(), proofCommands: ['true'], ...overrides }
}

function stagedInput(proofStages: readonly (readonly string[])[], overrides: Partial<GateSettings> = {}): GateInput {
  return { ...gateSettings(), ...overrides, proofStages }
}

function scratchPath(name: string): string {
  return `'${join(scratch, name).replaceAll("'", "'\\''")}'`
}

function waitFor(condition: string, timeoutExitCode: number = 97): string {
  return `attempts=0; until ${condition}; do [ "$attempts" -lt 100 ] || exit ${timeoutExitCode}; attempts=$((attempts + 1)); sleep 0.02; done`
}

function recordPid(marker: string): string {
  return `printf '%s\\n' "$$" > ${marker}`
}

function processHasExited(marker: string): string {
  return `test -s ${marker} && ! kill -0 "$(cat ${marker})" 2>/dev/null`
}

function controlFirstProofDeadline(t: TestContext, timeoutMs: number): () => void {
  const scheduleTimeout = globalThis.setTimeout
  let expire: (() => void) | undefined
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]): NodeJS.Timeout => {
    const timer = scheduleTimeout(callback, delay, ...args)
    if (delay === timeoutMs && expire === undefined) {
      expire = () => {
        clearTimeout(timer)
        callback(...args)
      }
    }
    return timer
  })
  return () => {
    assert.ok(expire, 'The first proof must schedule its deadline')
    expire()
  }
}

beforeEach((t) => {
  const inheritedGitEnvironment = Object.entries(process.env).filter(([name]) => name.startsWith('GIT_'))
  t.after(() => {
    delete process.env.GIT_CONFIG_GLOBAL
    delete process.env.GIT_CONFIG_NOSYSTEM
    Object.assign(process.env, Object.fromEntries(inheritedGitEnvironment))
  })
  for (const [name] of inheritedGitEnvironment) delete process.env[name]
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  directory = mkdtempSync(join(tmpdir(), 'gate-repo-'))
  scratch = mkdtempSync(join(tmpdir(), 'gate-scratch-'))
  git('init', '-q', '--template=')
  git('config', 'user.name', 'Gate Test')
  git('config', 'user.email', 'gate@example.com')
  writeFileSync(join(directory, 'tracked.txt'), 'one\n')
  git('add', '.')
  git('commit', '-q', '-m', 'initial')
  baseSha = git('rev-parse', 'HEAD')
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
  rmSync(scratch, { recursive: true, force: true })
})

test('runs every proof command in order even after an earlier one fails', async () => {
  const firstPid = scratchPath('first-pid')
  const secondStarted = scratchPath('second-started')
  const first = `${recordPid(firstPid)}; ${waitFor(`test -f ${secondStarted}`, 1)}; exit 2`
  const second = `touch ${secondStarted}; ${processHasExited(firstPid)}`
  const proofCommands = [first, second, 'exit 3']
  const result = await runGate(input({ proofCommands }))
  assert.deepEqual(result.commands.map((entry) => entry.exitCode), [1, 0, 3], 'Legacy proof commands must not overlap')
  assert.deepEqual(result.commands.map((entry) => entry.command), proofCommands)
})

test('returns staged results in declaration order despite overlapping commands finishing out of order', async () => {
  const firstPid = scratchPath('first-pid')
  const secondPid = scratchPath('second-pid')
  const first = `${recordPid(firstPid)}; ${waitFor(processHasExited(secondPid))}; echo first`
  const second = `${waitFor(`test -s ${firstPid}`)}; echo second; ${recordPid(secondPid)}`
  const next = `${processHasExited(firstPid)} && echo next`

  const result = await runGate(stagedInput([[first, second], [next]]))

  assert.deepEqual(result.commands, [
    { command: first, exitCode: 0, outputTail: 'first' },
    { command: second, exitCode: 0, outputTail: 'second' },
    { command: next, exitCode: 0, outputTail: 'next' },
  ])
  assert.equal(result.passed, true)
})

test('waits for a later-declared peer to exit before starting the next stage', async () => {
  const firstPid = scratchPath('first-pid')
  const peerPid = scratchPath('peer-pid')
  const nextStartedEarly = scratchPath('next-started-early')
  const first = `${waitFor(`test -s ${peerPid}`)}; ${recordPid(firstPid)}`
  const peer = `${recordPid(peerPid)}; ${waitFor(processHasExited(firstPid))}; ${waitFor(`test -f ${nextStartedEarly}`, 0)}`
  const next = `${processHasExited(peerPid)} || { touch ${nextStartedEarly}; exit 1; }`

  const result = await runGate(stagedInput([[first, peer], [next]]))

  assert.deepEqual(result.commands.map(({ exitCode }) => exitCode), [0, 0, 0], 'The next stage must wait for the later-declared peer to exit')
})

test('fails a clean staged gate when one proof exits non-zero', async () => {
  const result = await runGate(stagedInput([['true'], ['true', 'exit 7']]))

  assert.equal(result.headMoved, false)
  assert.deepEqual(result.unattributed, [])
  assert.deepEqual(result.commands.map(({ exitCode }) => exitCode), [0, 0, 7])
  assert.equal(result.passed, false)
})

test('stops at a failed stage only after draining its commands', async () => {
  const attempts = scratchPath('attempts')
  const failedPid = scratchPath('failed-pid')
  const retryStarted = scratchPath('retry-started')
  const failed = `${waitFor(`test -f ${retryStarted}`)}; echo failure >> ${attempts}; echo failed >&2; ${recordPid(failedPid)}; exit 7`
  const retry = `echo retry >> ${attempts}
    if [ -f ${retryStarted} ]; then
      ${waitFor(processHasExited(failedPid))}
      echo changed > tracked.txt
      touch unexpected.txt
      echo recovered
    else
      touch ${retryStarted}
      sleep 10
    fi`
  const peer = `echo peer >> ${attempts}; echo succeeded`
  const skipped = `touch ${scratchPath('skipped')}`

  const result = await runGate(stagedInput([[failed, retry, peer], [skipped]], {
    baseSha: '0'.repeat(baseSha.length),
    attributablePaths: ['tracked.txt'],
    proofTimeoutSeconds: 1.5,
  }))

  assert.equal(existsSync(join(scratch, 'skipped')), false, 'Gate started a later stage after a failure')
  assert.deepEqual(result, {
    passed: false,
    headMoved: true,
    headSha: baseSha,
    commands: [
      { command: failed, exitCode: 7, outputTail: 'failed' },
      { command: retry, exitCode: 0, outputTail: 'recovered' },
      { command: peer, exitCode: 0, outputTail: 'succeeded' },
    ],
    changedPaths: ['tracked.txt', 'unexpected.txt'],
    unattributed: ['unexpected.txt'],
  })
  assert.deepEqual(readFileSync(join(scratch, 'attempts'), 'utf8').trim().split('\n').sort(), ['failure', 'peer', 'retry', 'retry'])
})

test('returns the successful result of a staged peer active during timeout termination', async (t) => {
  const firstActive = scratchPath('first-active')
  const peerActive = scratchPath('peer-active')
  const retryStarted = scratchPath('retry-started')
  const first = `if [ -f ${firstActive} ]; then touch ${retryStarted}; printf retried; else touch ${firstActive}; sleep 4; exit 98; fi`
  const peer = `
    (set -C; : > ${peerActive}) 2>/dev/null || { printf 'peer restarted' >&2; exit 99; }
    ${waitFor(`test -f ${retryStarted}`)}
    printf survived`
  const proofTimeoutSeconds = 5
  const expireFirstProof = controlFirstProofDeadline(t, proofTimeoutSeconds * 1000)
  const areBothActive = (): boolean => ['first-active', 'peer-active'].every((name) => existsSync(join(scratch, name)))

  const running = runGate(stagedInput([[first, peer]], { proofTimeoutSeconds }))
  for (let attempt = 0; attempt < 100 && !areBothActive(); attempt += 1) await sleep(10)
  const bothActive = areBothActive()
  if (bothActive) expireFirstProof()
  const { commands } = await running

  assert.ok(bothActive, 'Both proofs must be active before the first deadline fires')
  assert.deepEqual(commands[0], { command: first, exitCode: 0, outputTail: 'retried' })
  assert.deepEqual(commands[1], { command: peer, exitCode: 0, outputTail: 'survived' }, 'The staged peer must survive timeout termination and finish before Gate returns')
})

test('drains a stage when a command cannot be launched', async () => {
  const invalid = 'echo \0'
  const peer = 'echo changed > peer.txt'

  const result = await runGate(stagedInput([[invalid, peer], ['echo skipped']]))

  assert.equal(result.passed, false)
  assert.deepEqual(result.commands.map(({ command, exitCode }) => ({ command, exitCode })), [
    { command: invalid, exitCode: null },
    { command: peer, exitCode: 0 },
  ])
  assert.match(result.commands[0]?.outputTail ?? '', /null bytes/)
  assert.deepEqual(result.unattributed, ['peer.txt'])
})

test('runs proof commands inside the given directory', async () => {
  const result = await runGate(input({ proofCommands: ['pwd -P'] }))
  assert.equal(result.commands[0]?.outputTail.trim(), execFileSync('pwd', ['-P'], { cwd: directory, encoding: 'utf8' }).trim())
})

test('keeps only the last lines of the combined output', async () => {
  const result = await runGate(input({ proofCommands: ['seq 1 100'] }))
  const lines = result.commands[0]?.outputTail.split('\n').filter((line) => line !== '') ?? []
  assert.equal(lines.length, OUTPUT_TAIL_LINES)
  assert.equal(lines[0], '61')
  assert.equal(lines.at(-1), '100')
})

test('captures standard error in the output tail', async () => {
  const result = await runGate(input({ proofCommands: ['echo problem >&2'] }))
  assert.match(result.commands[0]?.outputTail ?? '', /problem/)
})

test('fails when any command exits non-zero', async () => {
  const result = await runGate(input({ proofCommands: ['true', 'false'] }))
  assert.equal(result.passed, false)
})

test('lists untracked files in subdirectories as unattributed bare paths', async () => {
  mkdirSync(join(directory, 'src', 'deep'), { recursive: true })
  writeFileSync(join(directory, 'src', 'deep', 'stray.ts'), 'x\n')
  const result = await runGate(input())
  assert.deepEqual(result.unattributed, ['src/deep/stray.ts'])
  assert.equal(result.passed, false)
})

test('does not list attributable paths as unattributed', async () => {
  writeFileSync(join(directory, 'tracked.txt'), 'two\n')
  const result = await runGate(input({ attributablePaths: ['tracked.txt'] }))
  assert.deepEqual(result.changedPaths, ['tracked.txt'])
  assert.deepEqual(result.unattributed, [])
  assert.equal(result.passed, true)
})

test('reports the new path of a rename', async () => {
  git('mv', 'tracked.txt', 'renamed.txt')
  const result = await runGate(input())
  assert.deepEqual(result.unattributed, ['renamed.txt'])
})

test('marks the head as moved and fails when HEAD differs from the base', async () => {
  writeFileSync(join(directory, 'tracked.txt'), 'two\n')
  git('commit', '-q', '-am', 'second')
  const result = await runGate(input())
  assert.equal(result.headMoved, true)
  assert.equal(result.headSha, git('rev-parse', 'HEAD'))
  assert.equal(result.passed, false)
})

test('records an environment timeout after a command times out twice', async () => {
  const result = await runGate(input({ proofCommands: ['echo started; sleep 2'], proofTimeoutSeconds: 0.2 }))
  const entry = result.commands[0]
  assert.equal(entry?.exitCode, null)
  assert.equal(entry?.reason, 'environment-timeout')
  assert.match(entry?.outputTail ?? '', /started/)
  assert.equal(result.passed, false)
})

test('uses the second run when a command times out once and then succeeds', async () => {
  const marker = join(scratch, 'ran-once')
  const command = `if [ -f ${marker} ]; then exit 0; fi; touch ${marker}; sleep 2`
  const result = await runGate(input({ proofCommands: [command], proofTimeoutSeconds: 0.3 }))
  assert.equal(result.commands[0]?.exitCode, 0)
  assert.equal(result.commands[0]?.reason, undefined)
  assert.equal(result.passed, true)
})

test('rejects with the git message instead of crashing when the directory does not exist', async () => {
  const missingDirectory = join(scratch, 'missing')

  await assert.rejects(runGate(input({ directory: missingDirectory })), /git rev-parse HEAD failed/)
})

test('runChecks runs the checks in order and stops at the first failure', async () => {
  const results = await runChecks({ directory, commands: ['echo first', 'exit 4', 'echo never'], timeoutSeconds: 5 })
  assert.deepEqual(results.map(({ command, exitCode }) => ({ command, exitCode })), [
    { command: 'echo first', exitCode: 0 },
    { command: 'exit 4', exitCode: 4 },
  ])
  assert.equal(results[0].outputTail, 'first')
})

test('runChecks runs every check when all of them pass', async () => {
  const results = await runChecks({ directory, commands: ['true', 'true'], timeoutSeconds: 5 })
  assert.deepEqual(results.map(({ exitCode }) => exitCode), [0, 0])
})
