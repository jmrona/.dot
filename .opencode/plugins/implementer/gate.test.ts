import assert from 'node:assert/strict'
import childProcess, { execFileSync, spawnSync, type ChildProcess, type ExecFileException, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { OUTPUT_TAIL_LINES, runChecks, runGate, type GateCommandResult, type GateInput } from './gate.ts'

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

function waitForMarker(name: string): Promise<boolean> {
  return waitForCondition(() => existsSync(join(scratch, name)))
}

function leaderHasExited(name: string): boolean {
  const marker = join(scratch, name)
  if (!existsSync(marker)) return false
  const pid = Number.parseInt(readFileSync(marker, 'utf8'), 10)
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

async function waitForCondition(condition: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (condition()) return true
    await sleep(10)
  }
  return false
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function termResistantCommand(): string {
  const script = `
    const { writeFileSync } = require('node:fs');
    const [pid, terminated, fallback] = process.argv.slice(1);
    process.on('SIGTERM', () => writeFileSync(terminated, 'TERM'));
    setTimeout(() => writeFileSync(fallback, 'natural exit'), 1500);
    writeFileSync(pid, String(process.pid));
  `
  const args = ['pid', 'terminated', 'fallback'].map(scratchPath)
  return `exec ${shellQuote(process.execPath)} -e ${shellQuote(script)} ${args.join(' ')}`
}

function controlFirstProofDeadline(t: TestContext, timeoutMs: number): () => void {
  const scheduleTimeout = globalThis.setTimeout
  const realNow = performance.now.bind(performance)
  let expiredNow: number | undefined
  t.mock.method(performance, 'now', (): number => expiredNow ?? realNow())
  let expire: (() => void) | undefined
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]): NodeJS.Timeout => {
    const timer = scheduleTimeout(callback, delay, ...args)
    if (expire === undefined) {
      expire = () => {
        clearTimeout(timer)
        expiredNow = realNow() + timeoutMs
        try {
          callback(...args)
        } finally {
          expiredNow = undefined
        }
      }
    }
    return timer
  })
  return () => {
    assert.ok(expire, 'The first proof must schedule its deadline')
    expire()
  }
}

function observeDiagnosticGit(t: TestContext): { head: ChildProcess | undefined; statusCompleted: Promise<boolean> } {
  const { promise: statusCompleted, resolve: recordStatusExit } = Promise.withResolvers<boolean>()
  const state: { head: ChildProcess | undefined; statusCompleted: Promise<boolean> } = { head: undefined, statusCompleted }
  const { execFile } = childProcess
  const spy = t.mock.method(childProcess, 'execFile', (
    file: string, args: readonly string[], options: ExecFileOptionsWithStringEncoding,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
  ): ChildProcess => {
    const child = execFile(file, args, options, callback)
    if (file === 'git' && args[0] === 'rev-parse') state.head = child
    if (file === 'git' && args[0] === 'status') {
      child.once('close', (code: number | null): void => recordStatusExit(code === 0))
    }
    return child
  })
  syncBuiltinESMExports()
  t.after(() => {
    spy.mock.restore()
    syncBuiltinESMExports()
  })
  return state
}

function holdDiagnosticBudget(t: TestContext): () => boolean {
  const scheduleTimeout = globalThis.setTimeout
  let expire: (() => void) | undefined
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]): NodeJS.Timeout => {
    if (delay !== 1000) return scheduleTimeout(callback, delay, ...args)
    const timer = scheduleTimeout((): void => {}, delay)
    expire = (): void => {
      clearTimeout(timer)
      callback(...args)
    }
    return timer
  })
  return (): boolean => {
    if (expire === undefined) return false
    expire()
    return true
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
      exec sleep 10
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
  const first = `if [ -f ${firstActive} ]; then touch ${retryStarted}; printf retried; else touch ${firstActive}; exec sleep 4; fi`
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

test('rejects a legacy proof launch failure without starting the next command', async () => {
  const next = scratchPath('next')

  await assert.rejects(runGate(input({ proofCommands: ['echo \0', `touch ${next}`] })), /null bytes/)

  assert.equal(existsSync(join(scratch, 'next')), false)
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

test('marks byte truncation when a proof writes a very long line', async () => {
  const script = "process.stdout.write('x'.repeat(256 * 1024) + '\\nlast line\\n')"
  const command = `exec ${shellQuote(process.execPath)} -e ${shellQuote(script)}`
  const result = await runGate(input({ proofCommands: [command] }))
  const tail = result.commands[0]?.outputTail ?? ''

  assert.match(tail.slice(0, 64), /^\[output truncated by byte limit\]\n/)
  assert.ok(Buffer.byteLength(tail) < 70 * 1024)
  assert.ok(tail.endsWith('\nlast line'))
})

test('marks line-only truncation in an unconfirmed proof', async (t) => {
  const proof = `seq 1 45; sleep 3 & ${recordPid(scratchPath('leader'))}; exit 0`
  const expire = controlFirstProofDeadline(t, 5000)
  const running = runGate(input({ proofCommands: [proof] }))
  const leaderExited = await waitForCondition(() => leaderHasExited('leader'))
  if (leaderExited) expire()
  const result = await running

  assert.ok(leaderExited, 'The proof leader must exit while the descendant still holds the pipes')
  assert.equal(result.reason, 'shell-cleanup-unconfirmed')
  const [marker, ...tail] = result.commands[0]?.outputTail.split('\n') ?? []
  assert.equal(marker, '[output truncated by line limit]', 'The unconfirmed proof did not mark discarded lines')
  assert.equal(tail.length, OUTPUT_TAIL_LINES)
  assert.equal(tail[0], '6')
  assert.equal(tail.at(-1), '45')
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
  const result = await runGate(input({ proofCommands: ['echo started; exec sleep 2'], proofTimeoutSeconds: 0.2 }))
  const entry = result.commands[0]
  assert.equal(entry?.exitCode, null)
  assert.equal(entry?.reason, 'environment-timeout')
  assert.match(entry?.outputTail ?? '', /started/)
  assert.equal(result.passed, false)
})

test('does not probe or signal the group after ordinary proof close', async (t): Promise<void> => {
  const kill = t.mock.method(process, 'kill', (_pid: number, _signal?: NodeJS.Signals | number): true => true)
  const command = 'printf completed'

  const result = await runGate(input({ proofCommands: [command] }))

  assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [], 'Ordinary proof close must not call process.kill')
  assert.deepEqual(result.commands, [{ command, exitCode: 0, outputTail: 'completed' }])
})

test('does not retry a naturally closed proof when the group probe returns EPERM', async (t): Promise<void> => {
  const proofTimeoutSeconds = 5
  let now = 0
  t.mock.method(performance, 'now', (): number => now)
  const kill = t.mock.method(process, 'kill', (_pid: number, signal?: NodeJS.Signals | number): true => {
    if (signal === 0) throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' })
    return true
  })
  const command = `printf x >> ${scratchPath('attempts')}; printf completed`

  const running = runGate(input({ proofCommands: [command], proofTimeoutSeconds }))
  now = proofTimeoutSeconds * 1000 + 1
  const result = await running

  assert.equal(readFileSync(join(scratch, 'attempts'), 'utf8'), 'x', 'EPERM must not authorise a retry')
  assert.ok(kill.mock.calls.some(({ arguments: [pid, signal] }) => pid < 0 && signal === 0), 'The closed proof group must be probed')
  assert.equal(result.reason, 'shell-cleanup-unconfirmed')
  assert.deepEqual(result.commands, [{ command, exitCode: null, outputTail: 'completed', reason: 'shell-cleanup-unconfirmed' }])
})

test('retries a TERM-resistant proof only after its original process is killed', async (t) => {
  const pid = scratchPath('pid')
  const command = `if test -s ${pid}; then ${processHasExited(pid)} && echo retried; else ${termResistantCommand()}; fi`
  const expire = controlFirstProofDeadline(t, 5000)
  const running = runGate(input({ proofCommands: [command] }))
  const firstStarted = await waitForMarker('pid')
  if (firstStarted) expire()
  const result = await running

  assert.ok(firstStarted)
  assert.equal(existsSync(join(scratch, 'terminated')), true)
  assert.equal(existsSync(join(scratch, 'fallback')), false, 'The original attempt reached its natural fallback instead of being killed')
  assert.deepEqual(result.commands, [{ command, exitCode: 0, outputTail: 'retried' }])
})

test('Gate timing records a timed-out attempt separately from its successful retry', async (t) => {
  const marker = scratchPath('started')
  const proof = `if test -s ${marker}; then printf retried; else ${recordPid(marker)}; exec sleep 4; fi`
  const expire = controlFirstProofDeadline(t, 5000)
  const spans: { identity: unknown; outcome?: string }[] = []
  const startTiming = (identity: unknown): ((outcome: string) => void) => {
    const span: (typeof spans)[number] = { identity }
    spans.push(span)
    return (outcome): void => { span.outcome = outcome }
  }
  const running = runGate({ ...stagedInput([[proof], ['true']]), startTiming })
  const firstStarted = await waitForMarker('started')
  if (firstStarted) expire()
  const result = await running

  assert.ok(firstStarted)
  assert.equal(result.passed, true)
  assert.equal(result.commands[0]?.outputTail, 'retried')
  assert.deepEqual(spans, [
    { identity: { phase: 'gate-shell' }, outcome: 'success' },
    { identity: { phase: 'gate-attempt', stageIndex: 0, commandIndex: 0, attempt: 1 }, outcome: 'timeout' },
    { identity: { phase: 'gate-attempt', stageIndex: 0, commandIndex: 0, attempt: 2 }, outcome: 'success' },
    { identity: { phase: 'gate-attempt', stageIndex: 1, commandIndex: 0, attempt: 1 }, outcome: 'success' },
    { identity: { phase: 'gate-git', mode: 'ordinary' }, outcome: 'success' },
  ])
})

test('cancels an active TERM-resistant task check without retrying it', async () => {
  const pid = scratchPath('pid')
  const command = `if test -s ${pid}; then touch ${scratchPath('retried')}; else ${termResistantCommand()}; fi`
  const controller = new AbortController()
  const checks = { directory, commands: [command], timeoutSeconds: 5, signal: controller.signal }
  const running = runChecks(checks)
  const checkStarted = await waitForMarker('pid')
  controller.abort()
  const results = await running

  assert.ok(checkStarted)
  assert.equal(results[0]?.reason, 'cancelled')
  assert.ok(existsSync(join(scratch, 'terminated')))
  assert.ok(!existsSync(join(scratch, 'fallback')))
  assert.ok(!existsSync(join(scratch, 'retried')))
})

test('returns a failed check when EMFILE leaves the child without streams', () => {
  const gateUrl = new URL('./gate.ts', import.meta.url).href
  const script = `
    import { closeSync, openSync } from 'node:fs'
    import { runChecks } from ${JSON.stringify(gateUrl)}
    const descriptors = []
    try {
      for (;;) descriptors.push(openSync('/dev/null', 'r'))
    } catch (error) {
      if (error.code !== 'EMFILE') throw error
    }
    let results
    try {
      results = await runChecks({ directory: process.cwd(), commands: ['true'], timeoutSeconds: 5 })
    } finally {
      for (const descriptor of descriptors) closeSync(descriptor)
    }
    console.log(JSON.stringify(results))
  `
  const runner = spawnSync('sh', ['-c', 'ulimit -n 64 && exec "$@"', 'limited-node', process.execPath, '--input-type=module', '-e', script], {
    cwd: directory, encoding: 'utf8', timeout: 5000,
  })

  assert.equal(runner.status, 0, `The task-check runner terminated after an EMFILE launch failure:\n${runner.stderr}`)
  const [result] = JSON.parse(runner.stdout) as readonly GateCommandResult[]
  assert.notEqual(result?.exitCode, 0)
  assert.match(result?.outputTail ?? '', /^spawn sh EMFILE$/)
})

test('keeps admission open when a failed launch closes after the deadline', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', (): number => now)
  const admission = new AbortController()
  const running = runChecks({
    directory: join(scratch, 'missing-cwd'), commands: ['true'], timeoutSeconds: 5, admission,
  })

  now = 5001
  const [result] = await running

  assert.equal(result?.reason, undefined, 'A launch failure was reported as unconfirmed shell cleanup')
  assert.equal(admission.signal.aborted, false)
  assert.notEqual(result?.exitCode, 0)
  assert.match(result?.outputTail ?? '', /^spawn sh ENOENT$/)
})

test('classifies cancellation at the deadline as a timeout without retrying', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', (): number => now)
  const controller = new AbortController()
  const command = `printf x >> ${scratchPath('attempts')}; exec sleep 2`
  const running = runChecks({ directory, commands: [command], timeoutSeconds: 5, signal: controller.signal })
  const started = await waitForMarker('attempts')

  now = 5000
  controller.abort()
  const results = await running

  assert.ok(started, 'The check must start before cancellation')
  assert.deepEqual(results, [{ command, exitCode: null, outputTail: '', reason: 'environment-timeout' }])
  assert.equal(readFileSync(join(scratch, 'attempts'), 'utf8'), 'x')
})

test('keeps a zero exit after the deadline as a timeout when admission closes', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', (): number => now)
  const admission = new AbortController()
  const command = `printf x >> ${scratchPath('attempts')}; printf completed; exit 0`
  const running = runChecks({ directory, commands: [command], timeoutSeconds: 5, admission })

  now = 5001
  admission.abort()
  const results = await running

  assert.deepEqual(results, [{ command, exitCode: null, outputTail: 'completed', reason: 'environment-timeout' }])
  assert.equal(readFileSync(join(scratch, 'attempts'), 'utf8'), 'x')
})

test('reschedules long proof deadlines until the monotonic deadline elapses', async (t) => {
  const maxTimerMs = 2 ** 31 - 1
  const timeoutMs = maxTimerMs + 10
  let now = 0
  t.mock.method(performance, 'now', (): number => now)
  const scheduled: { delay: number | undefined; fire: () => void }[] = []
  const scheduleTimeout = globalThis.setTimeout
  let captureDeadline = true
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]): NodeJS.Timeout => {
    const timer = scheduleTimeout(callback, Math.min(maxTimerMs, Math.max(1, delay ?? 1)), ...args)
    if (captureDeadline) {
      scheduled.push({ delay, fire: () => { clearTimeout(timer); callback(...args) } })
    }
    return timer
  })
  const admission = new AbortController()
  const controller = new AbortController()
  const command = 'exec sleep 2'
  const running = runChecks({ directory, commands: [command], timeoutSeconds: timeoutMs / 1000, admission, signal: controller.signal })

  try {
    assert.equal(scheduled[0]?.delay, maxTimerMs, 'The first timer exceeds the timer limit')
    now = maxTimerMs - 1
    scheduled[0].fire()
    assert.equal(scheduled[1]?.delay, 11, 'An early callback must reschedule the remaining time')
    now = timeoutMs - 0.25
    scheduled[1].fire()
    assert.equal(scheduled[2]?.delay, 1, 'The final timer delay must be at least one millisecond')

    captureDeadline = false
    admission.abort()
    now = timeoutMs
    scheduled[2].fire()
    assert.deepEqual(await running, [{ command, exitCode: null, outputTail: '', reason: 'environment-timeout' }])
  } finally {
    captureDeadline = false
    controller.abort()
    await running
  }
})

test('stops legacy proofs when an exited leader leaves a descendant holding its pipes', async (t) => {
  const leader = scratchPath('leader')
  const descendant = `
    const { existsSync, writeFileSync } = require('node:fs');
    const [ready, terminated, fallback] = process.argv.slice(1);
    process.on('SIGTERM', () => writeFileSync(terminated, 'TERM'));
    setTimeout(() => { if (existsSync(ready)) writeFileSync(fallback, 'natural exit'); }, 2200);
    writeFileSync(ready, 'ready');
  `
  const args = ['ready', 'terminated', 'fallback'].map(scratchPath)
  const proof = `${shellQuote(process.execPath)} -e ${shellQuote(descendant)} ${args.join(' ')} & ${recordPid(leader)}; exit 0`
  const expire = controlFirstProofDeadline(t, 5000)
  const running = runGate(input({ proofCommands: [proof, `touch ${scratchPath('next')}`] }))
  const leaderExited = await waitForCondition(() => existsSync(join(scratch, 'ready')) && leaderHasExited('leader'))
  if (leaderExited) expire()
  const result = await running

  assert.ok(leaderExited)
  assert.equal(result.commands[0]?.reason, 'shell-cleanup-unconfirmed')
  assert.equal(existsSync(join(scratch, 'next')), false, 'A later legacy proof started after unconfirmed cleanup')
  assert.equal(existsSync(join(scratch, 'terminated')), false, 'The group received TERM after its leader exited')
  assert.equal(existsSync(join(scratch, 'fallback')), false, 'Gate waited for the inherited pipe to close naturally')
  assert.equal(result.passed, false)
})

test('drains an active staged peer after the unsafe proof closes admission', async (t) => {
  const leader = scratchPath('leader')
  const unsafe = `sleep 2 & ${recordPid(leader)}; echo inherited`
  const peer = `${waitFor(processHasExited(leader))}; sleep 1.1; touch ${scratchPath('peer-done')}; echo survived`
  const next = `touch ${scratchPath('next-stage')}`
  const expire = controlFirstProofDeadline(t, 5000)
  const admission = new AbortController()
  let peerFinishedAtClosure: boolean | undefined
  admission.signal.addEventListener('abort', () => {
    peerFinishedAtClosure = existsSync(join(scratch, 'peer-done'))
  }, { once: true })
  const running = runGate({ ...stagedInput([[unsafe, peer], [next]]), admission })
  const leaderExited = await waitForCondition(() => leaderHasExited('leader'))
  if (leaderExited) expire()
  const result = await running

  assert.ok(leaderExited)
  assert.equal(peerFinishedAtClosure, false)
  assert.deepEqual(result.commands, [
    { command: unsafe, exitCode: null, outputTail: 'inherited', reason: 'shell-cleanup-unconfirmed' },
    { command: peer, exitCode: 0, outputTail: 'survived' },
  ])
  assert.equal(existsSync(join(scratch, 'next-stage')), false)
})

test('retains status when a stalled HEAD read exceeds the unsafe Gate diagnostic budget', async (t) => {
  const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const wrapper = join(scratch, 'git')
  writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = rev-parse ]; then exec sleep 10; fi\nexec ${shellQuote(gitPath)} "$@"\n`)
  chmodSync(wrapper, 0o700)
  const originalPath = process.env.PATH
  t.after(() => { process.env.PATH = originalPath })
  process.env.PATH = `${scratch}:${originalPath}`
  writeFileSync(join(directory, 'status-marker.txt'), '')
  const diagnostics = observeDiagnosticGit(t)
  const expireBudget = holdDiagnosticBudget(t)
  const command = `sleep 4 & ${recordPid(scratchPath('leader'))}; echo inherited`

  const controller = new AbortController()
  const diagnosticOutcomes: string[] = []
  const startTiming = (identity: { phase: string; mode?: string }): ((outcome: string) => void) =>
    (outcome): void => {
      if (identity.phase === 'gate-git' && identity.mode === 'diagnostic') diagnosticOutcomes.push(outcome)
    }
  const running = runGate({ ...input({ proofCommands: [command] }), signal: controller.signal, startTiming })
  const leaderExited = await waitForCondition(() => leaderHasExited('leader'))
  controller.abort()
  const statusCompleted = await Promise.race([
    diagnostics.statusCompleted, running.then(() => false), sleep(5000, false, { ref: false }),
  ])
  const { head } = diagnostics
  const headWasStalled = head?.pid !== undefined && head.exitCode === null && head.signalCode === null
  const expired = expireBudget()
  const result = await running

  assert.ok(leaderExited, 'The proof leader must exit before cancellation')
  assert.ok(statusCompleted, 'Git status must complete while HEAD is stalled')
  assert.ok(headWasStalled, 'HEAD must still be running after Git status closes')
  assert.ok(expired, 'The unsafe Git diagnostic budget must be 1000 ms')
  assert.equal(result.reason, 'shell-cleanup-unconfirmed')
  assert.equal(result.headSha, null)
  assert.equal(result.headMoved, null)
  assert.match(result.gitErrors?.head ?? '', /git rev-parse HEAD.*timed out/)
  assert.deepEqual(result.changedPaths, ['status-marker.txt'])
  assert.equal(result.gitErrors?.status, undefined)
  assert.equal(result.commands[0]?.reason, 'shell-cleanup-unconfirmed')
  assert.deepEqual(diagnosticOutcomes, ['timeout'])
})

test('keeps the unsafe proof result when neither diagnostic Git read succeeds', async () => {
  const proof = 'sleep 2 & echo inherited'
  const result = await runGate(input({ directory: scratch, proofCommands: [proof], proofTimeoutSeconds: 0.1 }))

  assert.equal(result.reason, 'shell-cleanup-unconfirmed')
  assert.equal(result.headSha, null)
  assert.equal(result.headMoved, null)
  assert.equal(result.changedPaths, null)
  assert.equal(result.unattributed, null)
  assert.match(result.gitErrors?.head ?? '', /git rev-parse HEAD failed/)
  assert.match(result.gitErrors?.status ?? '', /git status --porcelain -uall failed/)
  assert.deepEqual(result.commands, [{ command: proof, exitCode: null, outputTail: 'inherited', reason: 'shell-cleanup-unconfirmed' }])
})

test('retains moved HEAD when only unsafe Git status fails', async (): Promise<void> => {
  git('commit', '--allow-empty', '-qm', 'Move fixture HEAD')
  const finalHead = git('rev-parse', 'HEAD')
  writeFileSync(join(directory, '.git', 'index'), 'invalid index\n')
  const admission = new AbortController()
  admission.abort()

  const result = await runGate({ ...input(), admission })

  assert.equal(result.headSha, finalHead, 'A failed Git status must not discard the final HEAD')
  assert.equal(result.headMoved, true)
  assert.equal(result.reason, 'shell-cleanup-unconfirmed')
  assert.equal(result.passed, false)
  assert.equal(result.changedPaths, null)
  assert.equal(result.unattributed, null)
  assert.deepEqual(Object.keys(result.gitErrors ?? {}), ['status'])
  assert.match(result.gitErrors?.status ?? '', /git status --porcelain -uall failed[\s\S]*index/)
})

test('does not refresh the Git index during unsafe Gate diagnostics', async () => {
  const index = join(directory, '.git', 'index')
  const originalIndex = readFileSync(index)
  utimesSync(join(directory, 'tracked.txt'), 1, 1)
  const admission = new AbortController()
  admission.abort()

  const result = await runGate({ ...input(), admission })

  assert.equal(result.reason, 'shell-cleanup-unconfirmed')
  assert.deepEqual(result.changedPaths, [])
  assert.ok(readFileSync(index).equals(originalIndex), 'Unsafe Gate diagnostics refreshed the Git index')
})

test('preserves ordinary Git index refresh during Gate status', async () => {
  const index = join(directory, '.git', 'index')
  const originalIndex = readFileSync(index)
  utimesSync(join(directory, 'tracked.txt'), 1, 1)

  const result = await runGate(input())

  assert.equal(result.passed, true)
  assert.ok(!readFileSync(index).equals(originalIndex), 'Ordinary Gate status did not refresh the Git index')
})

test('uses the second run when a command times out once and then succeeds', async () => {
  const marker = scratchPath('ran-once')
  const command = `if [ -f ${marker} ]; then exit 0; fi; touch ${marker}; exec sleep 2`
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

test('leaves out the wait after exit when the output closes with the command', async () => {
  const result = await runGate(input({ proofCommands: ['echo quick'] }))
  assert.equal(result.commands[0]?.waitedAfterExitMs, undefined)
})

test('gives proof commands a closed standard input', async () => {
  const result = await runGate(input({ proofCommands: ['cat'], proofTimeoutSeconds: 2 }))
  assert.equal(result.commands[0]?.exitCode, 0)
  assert.equal(result.commands[0]?.reason, undefined)
})

test('reports how long the gate waited for output after a command exited', async () => {
  const result = await runGate(input({ proofCommands: ['echo done; sleep 1.5 &'] }))
  assert.equal(result.commands[0]?.exitCode, 0)
  const waited = result.commands[0]?.waitedAfterExitMs ?? 0
  assert.ok(waited >= 1000, `waitedAfterExitMs was ${waited}`)
})

test('writes each command, its output and its timing to the shell log', async () => {
  const logDirectory = mkdtempSync(join(tmpdir(), 'gate-log-'))
  try {
    const logFile = join(logDirectory, 'nested', 'gate.log')
    const { fileLog } = await import('./shell-command.ts')
    await runGate(input({ proofCommands: ['echo hello-log'], log: fileLog(logFile) }))
    const log = readFileSync(logFile, 'utf8')
    assert.match(log, /START echo hello-log/)
    assert.match(log, /^hello-log$/m)
    assert.match(log, /END echo hello-log exit=0 reason=- duration=\d+ ms waitedAfterExit=\d+ ms/)
  } finally {
    rmSync(logDirectory, { recursive: true, force: true })
  }
})
