import assert from 'node:assert/strict'
import childProcess, { execFileSync, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import fsPromises, { readFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { Duplex } from 'node:stream'
import { after, test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { Schema } from 'effect'

import implementerPlugin, {
  buildImplementWaveSchemas,
  DEFAULT_CHILD_TIMEOUT_SECONDS,
  executeImplementWave,
  PROMPT_TEMPLATE_DIRECTORY,
  readPromptTemplates,
  registerImplementWave,
  type ImplementWaveContext,
  type ImplementWaveDependencies,
  type ImplementWaveOutput,
  type ImplementerApi,
  type SchemaModule,
  type ToolDefinition,
} from './index.ts'
import { runGate, type GateInput, type GateResult } from './gate.ts'
import type { WaveProgress } from './progress.ts'
import type { WaveTimings } from './wave-timings.ts'
import { createSlotSemaphore } from '../rate-guard/semaphore.ts'

interface RecordedCall {
  readonly method: string
  readonly args: unknown
}

interface FakeApiOptions {
  readonly failures?: Readonly<Record<string, string>>
  readonly replies?: readonly string[] | ((prompt: string) => string)
  readonly directory?: string | null
  readonly wait?: (sessionID: string) => Promise<void>
}

const DONE_REPLY = fenced({ status: 'DONE', summary: 'ok', tddEvidence: 'red to green', concerns: [], environmentFailures: [] })
const PASS_REPLY = fenced({ verdict: 'PASS', findings: [] })
const PASSING_GATE: GateResult = { passed: true, headMoved: false, headSha: 'base000', commands: [], changedPaths: ['src/T1.ts'], unattributed: [] }

function fenced(value: unknown): string {
  return '```json\n' + JSON.stringify(value) + '\n```'
}

function validInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const task = {
    id: 'T1', title: 'Title', brief: 'Brief', writes: ['src/T1.ts'], dependsOn: [],
    acceptance: ['works'], tier: 'standard', agentType: 'implementer',
  }
  return {
    baseSha: defaultRepository.baseSha, dirtyAtBase: [], models: { standard: 'openai/routine' },
    proofCommands: ['npm test'],
    completed: [], stopped: [], tasks: [task], ...overrides,
  }
}

function createFakeApi(options: FakeApiOptions = {}) {
  const wait = options.wait
  const calls: RecordedCall[] = []
  const tools: ToolDefinition[] = []
  const replies = typeof options.replies === 'function' ? [] : [...(options.replies ?? [])]
  const childReplies = new Map<string, string>()
  const record = async (method: string, args: unknown): Promise<void> => {
    calls.push({ method, args })
    const failureMessage = options.failures?.[method]
    if (failureMessage !== undefined) throw new Error(failureMessage)
  }
  const api: ImplementerApi = {
    session: {
      get: async (input) => {
        await record('session.get', input)
        const directory = options.directory === undefined ? defaultRepository.directory : options.directory
        return directory === null ? { id: input.sessionID } : { id: input.sessionID, location: { directory } }
      },
      switchAgent: (input) => record('session.switchAgent', input),
      switchModel: (input) => record('session.switchModel', input),
      synthetic: (input) => record('session.synthetic', input),
      hook: async () => undefined,
      create: async (input) => {
        await record('session.create', input)
        const id = `child-${childReplies.size + 1}`
        childReplies.set(id, replies.shift() ?? '')
        return { id }
      },
      prompt: (input) => {
        if (typeof options.replies === 'function') childReplies.set(input.sessionID, options.replies(input.text))
        return record('session.prompt', input)
      },
      wait: (input) => wait ? record('session.wait', input).then(() => wait(input.sessionID)) : record('session.wait', input),
      context: async ({ sessionID }) => [
        { type: 'assistant', content: [{ type: 'text', text: childReplies.get(sessionID) }] },
      ],
      interrupt: (input) => record('session.interrupt', input),
    },
    agent: { get: async () => ({ data: { model: { id: 'build-model', providerID: 'openai' } } }) },
    tool: {
      hook: async () => undefined,
      transform: async (callback) => {
        callback({ add: (tool) => tools.push(tool) })
      },
    },
  }
  return { api, calls, tools }
}

const progressDirectories: string[] = []

function createProgressDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'implementer-progress-'))
  progressDirectories.push(directory)
  return directory
}

const PROGRESS_FILE_ATTEMPTS = 50
const PROGRESS_FILE_DELAY_MS = 10

async function waitForProgressFile(progressFile: string): Promise<WaveProgress> {
  for (let attempt = 0; attempt < PROGRESS_FILE_ATTEMPTS; attempt += 1) {
    const text = await readFile(progressFile, 'utf8').catch(() => undefined)
    if (text !== undefined) {
      const progress: WaveProgress = JSON.parse(text)
      return progress
    }
    await sleep(PROGRESS_FILE_DELAY_MS)
  }
  throw new Error(
    `The wave progress file ${progressFile} did not appear after ${PROGRESS_FILE_ATTEMPTS} attempts ` +
      `of ${PROGRESS_FILE_DELAY_MS} ms each.`,
  )
}

after(() => {
  for (const directory of progressDirectories) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function createDependencies(options: FakeApiOptions = {}) {
  const fake = createFakeApi(options)
  const gateInputs: GateInput[] = []
  const dependencies: ImplementWaveDependencies = {
    api: fake.api,
    semaphore: createSlotSemaphore(2, async () => true),
    prompts: { implementer: 'TEMPLATE IMPLEMENTER', reviewer: 'TEMPLATE REVIEWER' },
    runGate: async (input) => {
      gateInputs.push(input)
      return PASSING_GATE
    },
    progressDirectory: createProgressDirectory(),
  }
  return { ...fake, dependencies, gateInputs }
}

function rootContext(agent = 'build'): ImplementWaveContext {
  return { sessionID: 'root', agent }
}

async function runWaveToResult(options: FakeApiOptions, agent = 'build', input: unknown = validInput()) {
  const fixture = createDependencies(options)
  const output = await executeImplementWave(fixture.dependencies, input, rootContext(agent))
  return { ...fixture, output, result: JSON.parse(output.output) }
}

function gitFixture(onCleanup: TestContext['after']): { directory: string; baseSha: string; git: (...args: string[]) => string } {
  const directory = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'implementer-wave-'))
  onCleanup(() => rmSync(directory, { recursive: true, force: true }))
  const git = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim()
  git('init', '-q', '--template=')
  mkdirSync(join(directory, 'src'))
  writeFileSync(join(directory, 'src/T1.ts'), 'export const original = true\n')
  git('add', 'src/T1.ts')
  git('-c', 'user.name=Wave Test', '-c', 'user.email=wave@example.test', 'commit', '-qm', 'Base')
  return { directory, baseSha: git('rev-parse', 'HEAD'), git }
}

const defaultRepository = gitFixture(after)

test('executeImplementWave supplies the changed contents to the reviewer', async (t) => {
  const { directory, baseSha } = gitFixture((cleanup) => t.after(cleanup))
  writeFileSync(join(directory, 'src/T1.ts'), 'export const actualChange = 12345\n')
  const { calls } = await runWaveToResult({ directory, replies: [DONE_REPLY, PASS_REPLY] }, 'build', validInput({ baseSha }))
  const reviewerPrompt = calls.filter((call) => call.method === 'session.prompt')[1]?.args as { text: string }

  assert.match(reviewerPrompt.text, /^\+export const actualChange = 12345$/m)
})

function semaphoreCalls(dependencies: ImplementWaveDependencies): string[] {
  const calls: string[] = []
  const { semaphore } = dependencies
  const acquire = semaphore.acquire
  semaphore.acquire = (sessionID, callID, signal) => {
    calls.push(callID)
    return acquire(sessionID, callID, signal)
  }
  return calls
}

function twoTaskInput(baseSha: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const [first] = validInput().tasks as { writes: string[] }[]
  return validInput({
    baseSha,
    tasks: [first, { ...first, id: 'T2', writes: ['src/T2.ts'] }],
    ...overrides,
  })
}

test('blocks the task whose combined evidence exceeds 64 MiB without taking a slot', async (t) => {
  const { directory, git, baseSha } = gitFixture((cleanup) => t.after(cleanup))
  const largeText = `${'x'.repeat(1023)}\n`.repeat(33 * 1024)
  writeFileSync(join(directory, 'src/staged.ts'), largeText)
  git('add', 'src/staged.ts')
  writeFileSync(join(directory, 'src/T1.ts'), largeText)
  const input = twoTaskInput(baseSha)
  const [first] = input.tasks as { writes: string[] }[]
  first.writes.push('src/staged.ts')
  const { dependencies, calls } = createDependencies({ directory, replies: [DONE_REPLY, DONE_REPLY, PASS_REPLY] })
  const slotCalls = semaphoreCalls(dependencies)

  const output = await executeImplementWave(dependencies, input, rootContext()).catch(() => null)
  const result = output && JSON.parse(output.output)

  assert.equal(result?.tasks.T1.state, 'blocked')
  assert.match(result.tasks.T1.reason, /64 MiB/)
  assert.equal(result.tasks.T2.state, 'verified')
  assert.deepEqual(slotCalls, ['T2:review:0'])
  assert.equal(calls.filter((call) => call.method === 'session.create').length, 3)
})

interface GitCollectionBoundary {
  readonly indexStarted: string
  readonly releaseIndex: string
  readonly patchOutput: string
  readonly patchPid: string
  readonly patchTrace: string
}

const GIT_FIXTURE_TIMEOUT_MS = 10_000

function quoteGitFixtureArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function gitCollectionLauncher(git: string, boundary: GitCollectionBoundary): string {
  const quote = quoteGitFixtureArgument
  return `#!/bin/sh
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
case " $* " in
  *" ls-files --cached "*" -- src/T1.ts ")
    : > ${quote(boundary.indexStarted)}
    attempts=0
    until [ -f ${quote(boundary.releaseIndex)} ]; do
      [ "$attempts" -lt 1000 ] || exit 9
      attempts=$((attempts + 1))
      sleep 0.01
    done ;;
  *" diff "*" --cached "*" -- src/T1.ts ")
    printf '%s\\n' "$$" > ${quote(boundary.patchPid)}
    export GIT_TRACE2_EVENT=${quote(boundary.patchTrace)}
    for argument do
      shift
      if [ "$argument" = --cached ]; then set -- "$@" ${quote(`--output=${boundary.patchOutput}`)}; fi
      set -- "$@" "$argument"
    done ;;
esac
exec ${quote(git)} "$@"
`
}

function holdGitCollection(t: TestContext): GitCollectionBoundary {
  const directory = mkdtempSync(join(tmpdir(), 'review-git-boundary-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', cwd: directory }).trim()
  const boundary = {
    indexStarted: join(directory, 'index-started'),
    releaseIndex: join(directory, 'release-index'),
    patchOutput: join(directory, 'patch-output'),
    patchPid: join(directory, 'patch-pid'),
    patchTrace: join(directory, 'patch-trace'),
  }
  execFileSync('mkfifo', [boundary.patchOutput])
  writeFileSync(join(directory, 'git'), gitCollectionLauncher(git, boundary), { mode: 0o700 })
  const path = process.env.PATH
  process.env.PATH = [directory, path].filter(Boolean).join(':')
  t.after(() => {
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
  })
  return boundary
}

async function waitForGitBoundary(condition: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < GIT_FIXTURE_TIMEOUT_MS / 10; attempt += 1) {
    if (condition()) return
    await sleep(10)
  }
  assert.fail(message)
}

async function waitForGitPatch(boundary: GitCollectionBoundary): Promise<number> {
  await waitForGitBoundary(() =>
    existsSync(boundary.patchTrace) && readFileSync(boundary.patchTrace, 'utf8').includes('"event":"start"'),
  'The real Git diff must begin collecting before it is interrupted')
  const pid = gitPatchPid(boundary)
  assert.ok(pid !== undefined, 'The real Git diff must report its process ID')
  assert.doesNotThrow(() => process.kill(pid, 0), 'The real Git diff must remain in flight')
  return pid
}

function gitPatchPid(boundary: GitCollectionBoundary): number | undefined {
  if (!existsSync(boundary.patchPid)) return undefined
  const pid = Number(readFileSync(boundary.patchPid, 'utf8'))
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}

function gitPatchHasExited(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

async function expectGitPatchInterrupted(boundary: GitCollectionBoundary, pid: number): Promise<void> {
  await waitForGitBoundary(() => gitPatchHasExited(pid), 'The interrupted Git diff must exit')
  assert.doesNotMatch(readFileSync(boundary.patchTrace, 'utf8'), /"event":"exit"/)
}

async function waitForGitWave(running: Promise<ImplementWaveOutput>): Promise<ImplementWaveOutput> {
  const watchdog = new AbortController()
  const expired = sleep(GIT_FIXTURE_TIMEOUT_MS, undefined, { signal: watchdog.signal, ref: false })
    .then((): never => assert.fail('The wave did not finish after Git collection was interrupted'))
  try {
    return await Promise.race([running, expired])
  } finally {
    watchdog.abort()
  }
}

async function finishGitCollection(
  boundary: GitCollectionBoundary, controller: AbortController, running: Promise<ImplementWaveOutput>,
): Promise<void> {
  const reader = openSync(boundary.patchOutput, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    writeFileSync(boundary.releaseIndex, '')
    controller.abort()
    await waitForGitWave(running)
    const pid = gitPatchPid(boundary)
    if (pid !== undefined) await waitForGitBoundary(() => gitPatchHasExited(pid), 'The Git fixture must exit during cleanup')
  } finally {
    closeSync(reader)
  }
}

function controlCollectionClock(t: TestContext): (elapsedMs: number) => void {
  let now = 0
  const deadlines = new Map<NodeJS.Timeout, { due: number; expire: () => void }>()
  const { setTimeout: schedule, clearTimeout: cancel } = globalThis
  t.mock.method(performance, 'now', (): number => now)
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]): NodeJS.Timeout => {
    if (delay !== 1000) return schedule(callback, delay, ...args)
    const timer = schedule((): void => {}, GIT_FIXTURE_TIMEOUT_MS).unref()
    deadlines.set(timer, { due: now + delay, expire: (): void => callback(...args) })
    return timer
  })
  t.mock.method(globalThis, 'clearTimeout', (timer: NodeJS.Timeout | number | string | undefined): void => {
    if (typeof timer === 'object') deadlines.delete(timer)
    cancel(timer)
  })
  return (elapsedMs: number): void => {
    now = elapsedMs
    for (const [timer, { due, expire }] of deadlines) {
      if (due > now) continue
      clearTimeout(timer)
      expire()
    }
  }
}

test('blocks only the task that exceeds the total collection deadline', async (t) => {
  const { directory, baseSha } = gitFixture((cleanup) => t.after(cleanup))
  const boundary = holdGitCollection(t)
  const advanceClock = controlCollectionClock(t)
  const controller = new AbortController()
  const { dependencies, calls } = createDependencies({ directory, replies: [DONE_REPLY, DONE_REPLY, PASS_REPLY, PASS_REPLY] })
  const slotCalls = semaphoreCalls(dependencies)
  const input = twoTaskInput(baseSha, { childTimeoutSeconds: 1 })
  const running = executeImplementWave(dependencies, input, { ...rootContext(), signal: controller.signal })

  try {
    await waitForGitBoundary(() => existsSync(boundary.indexStarted), 'T1 must begin collecting index evidence')
    await waitForGitBoundary(() => slotCalls.includes('T2:review:0'), 'T2 must collect evidence before T1 exceeds its deadline')
    advanceClock(600)
    writeFileSync(boundary.releaseIndex, '')
    const pid = await waitForGitPatch(boundary)
    advanceClock(1000)
    const { tasks, timings } = JSON.parse((await waitForGitWave(running)).output)

    assert.equal(tasks.T1.state, 'blocked')
    assert.match(tasks.T1.reason, /Review evidence.*timed out.*1 second/i)
    assert.equal(tasks.T2.state, 'verified')
    assert.deepEqual(slotCalls, ['T2:review:0'])
    assert.equal(calls.filter((call) => call.method === 'session.create').length, 3)
    const phases: WaveTimings['phases'] = timings.phases
    assert.equal(phases.find((span) => span.phase === 'review-evidence' && span.taskID === 'T1')?.outcome, 'timeout')
    await expectGitPatchInterrupted(boundary, pid)
  } finally {
    await finishGitCollection(boundary, controller, running)
  }
})

test('interrupts active Git collection on cancellation without queuing a review', async (t) => {
  const { directory, baseSha } = gitFixture((cleanup) => t.after(cleanup))
  const boundary = holdGitCollection(t)
  writeFileSync(boundary.releaseIndex, '')
  const controller = new AbortController()
  const { dependencies } = createDependencies({ directory, replies: [DONE_REPLY] })
  const slotCalls = semaphoreCalls(dependencies)
  const running = executeImplementWave(dependencies, validInput({ baseSha }), { ...rootContext(), signal: controller.signal })

  try {
    const pid = await waitForGitPatch(boundary)
    controller.abort()
    const result = JSON.parse((await waitForGitWave(running)).output)

    assert.equal(result.status, 'aborted')
    assert.equal(result.reason, 'cancelled')
    await expectGitPatchInterrupted(boundary, pid)
    assert.deepEqual(slotCalls, [])
  } finally {
    await finishGitCollection(boundary, controller, running)
  }
})

test('cancels a reviewer waiting for a hard slot without dispatching it', async () => {
  const { dependencies, calls } = createDependencies({ replies: [DONE_REPLY] })
  const { semaphore } = dependencies
  semaphore.setLimit(1)
  assert.equal(await semaphore.acquire('other', 'occupied'), true)
  const controller = new AbortController()
  const { promise, resolve } = Promise.withResolvers<void>()
  const acquire = semaphore.acquire
  semaphore.acquire = (...args) => {
    const waiting = acquire(...args)
    if (args[1] === 'T1:review:0') resolve()
    return waiting
  }
  try {
    const wave = executeImplementWave(dependencies, validInput(), { ...rootContext(), signal: controller.signal })
    await promise
    controller.abort()
    const result = JSON.parse((await wave).output)

    assert.equal(result.status, 'aborted')
    assert.equal(result.reason, 'cancelled')
    assert.equal(calls.filter((call) => call.method === 'session.create').length, 1)
  } finally {
    semaphore.release()
  }
})

test('executeImplementWave returns invalid-args with the problem for invalid input', async () => {
  const { output, result, calls } = await runWaveToResult({}, 'build', { baseSha: 5 })

  assert.equal(result.status, 'invalid-args')
  assert.equal(typeof result.problem, 'string')
  assert.equal(output.metadata.status, 'invalid-args')
  assert.deepEqual(calls, [])
})

test('executeImplementWave returns nothing-to-run with held and remaining when no task can run', async () => {
  const base = (validInput().tasks as object[])[0]
  const blocked = validInput({
    stopped: ['T0'],
    tasks: [{ ...base, id: 'T0' }, { ...base, dependsOn: ['T0'] }],
  })

  const { result, calls } = await runWaveToResult({}, 'build', blocked)

  assert.equal(result.status, 'nothing-to-run')
  assert.deepEqual(result.held, ['T1'])
  assert.ok(Array.isArray(result.remaining))
  assert.equal(calls.some((call) => call.method === 'session.create'), false)
})

test('executeImplementWave reports already-build and reapplies the model when the root agent is build', async () => {
  const { result, calls } = await runWaveToResult({ replies: [DONE_REPLY, PASS_REPLY] })

  assert.equal(result.rootAgentSwitch, 'already-build')
  assert.ok(calls.some((call) => call.method === 'session.switchModel'))
  assert.equal(calls.some((call) => call.method === 'session.switchAgent'), false)
})

test('executeImplementWave switches a plan root session to build and reports switched', async () => {
  const { result, calls } = await runWaveToResult({ replies: [DONE_REPLY, PASS_REPLY] }, 'plan')

  assert.equal(result.rootAgentSwitch, 'switched')
  assert.deepEqual(calls.find((call) => call.method === 'session.switchAgent')?.args, { sessionID: 'root', agent: 'build' })
})

test('executeImplementWave reports failed with the message when switchAgent throws', async () => {
  const { result } = await runWaveToResult(
    { replies: [DONE_REPLY, PASS_REPLY], failures: { 'session.switchAgent': 'no such agent' } },
    'plan',
  )

  assert.equal(result.rootAgentSwitch, 'failed: no such agent')
  assert.equal(result.status, 'completed')
})

test('executeImplementWave aborts with an actionable reason when the root session has no directory', async () => {
  const { result, calls } = await runWaveToResult({ directory: null })

  assert.equal(result.status, 'aborted')
  assert.match(result.reason, /directory/)
  assert.equal(calls.some((call) => call.method === 'session.create'), false)
})

test('executeImplementWave runs the gate in the directory of the root session', async () => {
  const directory = join(defaultRepository.directory, 'src')
  const { gateInputs } = await runWaveToResult({ replies: [DONE_REPLY, PASS_REPLY], directory })

  assert.equal(gateInputs[0].directory, directory)
})

test('executeImplementWave completes a full wave with a verified task', async () => {
  const { result, output } = await runWaveToResult({ replies: [DONE_REPLY, PASS_REPLY] })

  assert.equal(result.status, 'completed')
  assert.equal(result.tasks.T1.state, 'verified')
  assert.equal(output.metadata.status, 'completed')
  assert.equal(result.safeToContinue, true)
  assert.deepEqual(result.safetyIssues, [])
  assert.equal(result.userAction, undefined)
})

test('executeImplementWave returns identical JSON text as output and content', async () => {
  const { output, result } = await runWaveToResult({ replies: [DONE_REPLY, PASS_REPLY] })

  assert.equal(output.content, output.output)
  assert.equal(output.output, JSON.stringify(result, null, 2))
  assert.equal(result.tasks.T1.report.tddEvidence, 'red to green')
})

test('executeImplementWave stops a slow child after childTimeoutSeconds from the arguments', async () => {
  const fixture = createDependencies({ replies: [DONE_REPLY] })
  fixture.api.session.wait = () => new Promise(() => undefined)

  const output = await executeImplementWave(fixture.dependencies, validInput({ childTimeoutSeconds: 0.01 }), rootContext())

  const result = JSON.parse(output.output)
  assert.equal(result.tasks.T1.state, 'blocked')
  assert.equal(result.safeToContinue, false, JSON.stringify(result.tasks.T1))
  assert.deepEqual(result.safetyIssues.map((issue: { taskID?: string }) => issue.taskID), ['T1'])
  assert.match(result.userAction, /idle or stopped/)
})

test('executeImplementWave writes the wave progress file while a child session runs', async () => {
  const fixture = createDependencies({ replies: [DONE_REPLY, PASS_REPLY] })
  const progressFile = join(fixture.dependencies.progressDirectory, 'root-session-id.json')
  let progressSeenByChild: WaveProgress | undefined
  let progressWaitError: unknown
  fixture.api.session.wait = async () => {
    try {
      progressSeenByChild = await waitForProgressFile(progressFile)
    } catch (error: unknown) {
      progressWaitError = error
    }
  }

  await executeImplementWave(fixture.dependencies, validInput(), { sessionID: 'root-session-id', agent: 'build' })

  assert.equal(progressWaitError, undefined)
  assert.equal(progressSeenByChild?.version, 1)
})

test('executeImplementWave removes the wave progress file once the wave ends', async () => {
  const fixture = createDependencies({ replies: [DONE_REPLY, PASS_REPLY] })
  const progressFile = join(fixture.dependencies.progressDirectory, 'root-session-id.json')
  let progressExistedDuringWave = false
  let progressWaitError: unknown
  fixture.api.session.wait = async () => {
    try {
      await waitForProgressFile(progressFile)
      progressExistedDuringWave = true
    } catch (error: unknown) {
      progressWaitError = error
    }
  }

  await executeImplementWave(fixture.dependencies, validInput(), { sessionID: 'root-session-id', agent: 'build' })

  assert.equal(progressWaitError, undefined)
  assert.equal(progressExistedDuringWave, true)
  assert.equal(existsSync(progressFile), false)
})

test('the default child timeout is 1800 seconds', () => {
  assert.equal(DEFAULT_CHILD_TIMEOUT_SECONDS, 1800)
})

test('registerImplementWave adds implement_wave with the given schemas', async () => {
  const { dependencies, tools } = createDependencies()
  const schemas = { input: { kind: 'input' }, output: { kind: 'output' } }

  await registerImplementWave(dependencies, schemas)

  assert.equal(tools.length, 1)
  assert.equal(tools[0].name, 'implement_wave')
  assert.equal(tools[0].input, schemas.input)
  assert.equal(tools[0].output, schemas.output)
  assert.match(tools[0].description, /blocks/)
})

test('the registered implement_wave tool delegates to executeImplementWave', async () => {
  const { dependencies, tools } = createDependencies()
  await registerImplementWave(dependencies, { input: {}, output: {} })

  const output = (await tools[0].execute({ baseSha: 5 }, rootContext())) as { metadata: { status: string } }

  assert.equal(output.metadata.status, 'invalid-args')
})

test('the registered tool serialises cancelled Gate diagnostics with a known HEAD', async (): Promise<void> => {
  const { dependencies, tools } = createDependencies({ replies: [DONE_REPLY, PASS_REPLY] })
  const gate: GateResult = {
    reason: 'cancelled', passed: false, headMoved: true, headSha: 'observed-head',
    commands: [{ command: 'printf tested', exitCode: 0, outputTail: 'tested' }],
    changedPaths: null, unattributed: null,
  }
  await registerImplementWave(
    { ...dependencies, runGate: async (): Promise<GateResult> => gate },
    buildImplementWaveSchemas(Schema as unknown as SchemaModule),
  )

  const output = await tools[0].execute(decodeRegisteredInput(tools[0], validInput()), rootContext())
  const result = JSON.parse(output.output)

  assert.equal(result.reason, 'cancelled')
  assert.deepEqual(result.gate, gate)
  assert.equal(result.tasks.T1.state, 'reviewed')
  assert.equal(output.metadata.status, 'aborted')
  assert.equal(output.content, output.output)
})

async function registeredToolFor(t: TestContext, replies: FakeApiOptions['replies'] = [DONE_REPLY, PASS_REPLY], wait?: FakeApiOptions['wait']): Promise<{
  tool: ToolDefinition
  directory: string
  baseSha: string
  git: (...args: string[]) => string
  calls: readonly RecordedCall[]
}> {
  const { directory, baseSha, git } = gitFixture((cleanup) => t.after(cleanup))
  const { api, tools, calls } = createFakeApi({ directory, replies, ...(wait === undefined ? {} : { wait }) })
  await registerImplementWave({
    api,
    semaphore: createSlotSemaphore(2, async () => true),
    prompts: await readPromptTemplates(PROMPT_TEMPLATE_DIRECTORY),
    runGate,
    progressDirectory: createProgressDirectory(),
  }, buildImplementWaveSchemas(Schema as unknown as SchemaModule))
  assert.equal(tools[0]?.name, 'implement_wave')
  return { tool: tools[0], directory, baseSha, git, calls }
}

function decodeRegisteredInput(tool: ToolDefinition, input: unknown): unknown {
  assert.ok(Schema.isSchema(tool.input))
  return Schema.decodeUnknownSync(tool.input as Schema.Decoder<unknown>)(input)
}

interface IsolatedSetupOptions {
  readonly existingLog?: boolean
  readonly hardLimit?: number
  readonly replies?: FakeApiOptions['replies']
}

async function isolatedSetup(
  t: TestContext, directory: string,
  { existingLog = false, hardLimit = 2, replies = [DONE_REPLY, PASS_REPLY] }: IsolatedSetupOptions = {},
): Promise<{ tool: ToolDefinition; logFile: string }> {
  const source = join(dirname(fileURLToPath(import.meta.url)), '../..')
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'implementer-setup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const plugin of ['implementer', 'rate-guard', 'mode-switch']) {
    const sourceDirectory = join(source, 'plugins', plugin)
    const targetDirectory = join(root, 'plugins', plugin)
    mkdirSync(targetDirectory, { recursive: true })
    for (const file of readdirSync(sourceDirectory).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))) {
      copyFileSync(join(sourceDirectory, file), join(targetDirectory, file))
    }
  }
  writeFileSync(join(root, 'plugins/rate-guard/config.json'), JSON.stringify({ maxConcurrentHardSubagents: hardLimit }))
  const prompts = join(root, 'skills/subagent-driven-development')
  mkdirSync(prompts, { recursive: true })
  for (const file of ['implementer-prompt.md', 'reviewer-prompt.md']) {
    copyFileSync(join(source, 'skills/subagent-driven-development', file), join(prompts, file))
  }
  symlinkSync(join(source, 'node_modules'), join(root, 'node_modules'))
  const logFile = join(root, 'plugins/implementer/progress/gate.log')
  if (existingLog) {
    mkdirSync(dirname(logFile), { recursive: true })
    writeFileSync(logFile, 'existing scratch log\n')
  }
  const { default: plugin } = await import(pathToFileURL(join(root, 'plugins/implementer/index.ts')).href)
  const { api, tools } = createFakeApi({ directory, replies })
  await plugin.setup(api)
  assert.equal(tools[0]?.name, 'implement_wave')
  return { tool: tools[0], logFile }
}

function isolateSetupGitEnvironment(t: TestContext): void {
  const inheritedGitEnvironment = Object.entries(process.env).filter(([name]) => name.startsWith('GIT_'))
  t.after(() => {
    for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name]
    Object.assign(process.env, Object.fromEntries(inheritedGitEnvironment))
  })
  for (const [name] of inheritedGitEnvironment) delete process.env[name]
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.GIT_OPTIONAL_LOCKS = '0'
}

test('default setup returns proof results without creating or appending a gate log', { timeout: 30000 }, async (t) => {
  isolateSetupGitEnvironment(t)
  const observedLogs: (string | null)[] = []
  for (const existing of [false, true]) {
    const { directory, baseSha } = gitFixture((cleanup) => t.after(cleanup))
    const { tool, logFile } = await isolatedSetup(t, directory, { existingLog: existing })
    const proofCommands = ['printf proof-output', 'printf failure-output; exit 7']
    const input = decodeRegisteredInput(tool, validInput({ baseSha, proofCommands }))
    const output = await tool.execute(input, rootContext())
    const result = JSON.parse(output.output)

    assert.equal(result.status, 'gate-failed')
    assert.equal(result.tasks.T1.state, 'reviewed')
    assert.deepEqual(result.gate.commands.map(({ command, exitCode, outputTail }: GateResult['commands'][number]) => ({
      command, exitCode, outputTail,
    })), [
      { command: proofCommands[0], exitCode: 0, outputTail: 'proof-output' },
      { command: proofCommands[1], exitCode: 7, outputTail: 'failure-output' },
    ])
    const timings: WaveTimings = result.timings
    assert.ok(timings.totalMs >= 0)
    const attempts = timings.phases.filter(({ phase }) => phase === 'gate-attempt')
    assert.deepEqual(attempts.map(({ outcome }) => outcome), ['success', 'failure'])
    assert.ok(attempts.every(({ durationMs }) => typeof durationMs === 'number' && durationMs >= 0))
    observedLogs.push(existsSync(logFile) ? readFileSync(logFile, 'utf8') : null)
  }
  assert.deepEqual(observedLogs, [null, 'existing scratch log\n'])
})

test('default setup uses the configured width when the registered input omits it', async (t): Promise<void> => {
  isolateSetupGitEnvironment(t)
  const { directory, baseSha } = gitFixture((cleanup) => t.after(cleanup))
  const { tool } = await isolatedSetup(t, directory, {
    hardLimit: 3,
    replies: (prompt) => prompt.includes('## Task under review') ? PASS_REPLY : DONE_REPLY,
  })
  const [template] = validInput().tasks as object[]
  const tasks = ['T3', 'T1', 'T5', 'T2', 'T4'].map((id) => ({ ...template, id, writes: [`src/${id}.ts`] }))
  const decoded = decodeRegisteredInput(tool, validInput({ baseSha, tasks, proofCommands: [] }))

  const result = JSON.parse((await tool.execute(decoded, rootContext())).output)

  assert.deepEqual(result.wave, ['T3', 'T1', 'T5'], 'The configured width must govern selection in plan order')
  assert.deepEqual(result.remaining, ['T2', 'T4'])
  assert.equal(result.status, 'completed')
})

function setupProofBarrier(directory: string): { command: string; ready: string; release: string } {
  const ready = join(directory, '.git', 'proof-ready')
  const release = join(directory, '.git', 'proof-release')
  const command = [
    `: > ${quoteGitFixtureArgument(ready)} || exit 8`,
    'attempts=0',
    `until test -f ${quoteGitFixtureArgument(release)}; do`,
    '[ "$attempts" -lt 1000 ] || exit 9; attempts=$((attempts + 1)); sleep 0.01',
    'done',
  ].join('\n')
  return { command, ready, release }
}

const RESULT_TIMING_FIELDS = /"(?:timings|totalMs|startMs|durationMs)"\s*:/

interface SetupProgressWrite {
  readonly path: string
  readonly contents: string
}

interface SetupProgressObservation {
  readonly writes: readonly SetupProgressWrite[]
  readonly publishedBeforeReplacement: readonly string[]
  readonly publishedBeforeRemoval: readonly string[]
  readonly isProgressPath: (path: string) => boolean
}

function recordSetupProgressWrites(t: TestContext, directory: string): readonly SetupProgressWrite[] {
  const writes: SetupProgressWrite[] = []
  const writeFile = fsPromises.writeFile
  t.mock.method(fsPromises, 'writeFile', async (...args: Parameters<typeof writeFile>): Promise<void> => {
    await writeFile(...args)
    const [path] = args
    if (typeof path === 'string' && path.startsWith(`${directory}${sep}`)) {
      writes.push({ path, contents: await readFile(path, 'utf8') })
    }
  })
  return writes
}

function observeSetupProgress(t: TestContext, file: string): SetupProgressObservation {
  const writes = recordSetupProgressWrites(t, dirname(file))
  const publishedSources = new Set<string>()
  const publishedBeforeReplacement: string[] = []
  const publishedBeforeRemoval: string[] = []
  const { rename, rm } = fsPromises
  t.mock.method(fsPromises, 'rename', async (...args: Parameters<typeof rename>): Promise<void> => {
    const [source, destination] = args
    if (destination === file) {
      if (typeof source === 'string') publishedSources.add(source)
      if (existsSync(file)) publishedBeforeReplacement.push(readFileSync(file, 'utf8'))
    }
    await rename(...args)
  })
  t.mock.method(fsPromises, 'rm', async (...args: Parameters<typeof rm>): Promise<void> => {
    try {
      if (args[0] === file) publishedBeforeRemoval.push(readFileSync(file, 'utf8'))
    } finally {
      await rm(...args)
    }
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return {
    writes, publishedBeforeReplacement, publishedBeforeRemoval,
    isProgressPath: (path: string): boolean => path === file || publishedSources.has(path),
  }
}

function assertSetupProgressWrites(
  { writes, publishedBeforeReplacement, publishedBeforeRemoval, isProgressPath }: SetupProgressObservation,
): void {
  const snapshots = writes.map(({ path, contents }, index): WaveProgress => {
    assert.ok(isProgressPath(path), `Unexpected progress write to ${path}`)
    const snapshot: WaveProgress = JSON.parse(contents)
    assert.doesNotMatch(contents, RESULT_TIMING_FIELDS,
      `Result timings must not leak into progress write ${index + 1} (Gate ${snapshot.gate.state})`)
    return snapshot
  })
  assert.equal(snapshots.length, 9, 'Expected only the initial progress write, three per child, and two for Gate')
  assert.equal(snapshots.at(-1)?.gate.state, 'passed', 'Progress capture must include the final Gate snapshot')
  assert.equal(publishedBeforeReplacement.length, snapshots.length - 1, 'Expected to read every progress snapshot before replacement')
  for (const [index, snapshot] of publishedBeforeReplacement.entries()) {
    assert.doesNotMatch(snapshot, RESULT_TIMING_FIELDS,
      `Result timings must not leak into published progress snapshot ${index + 1} before replacement`)
  }
  assert.equal(publishedBeforeRemoval.length, 1, 'Expected to read the published progress snapshot immediately before removal')
  const [finalSnapshot] = publishedBeforeRemoval
  assert.doesNotMatch(finalSnapshot, RESULT_TIMING_FIELDS, 'Result timings must not leak into the final published progress snapshot')
  assert.equal((JSON.parse(finalSnapshot) as WaveProgress).gate.state, 'passed')
}

test('default setup returns timings without persisting them in progress', { timeout: 30000 }, async (t): Promise<void> => {
  isolateSetupGitEnvironment(t)
  const { directory, baseSha } = gitFixture((cleanup) => t.after(cleanup))
  const { tool, logFile } = await isolatedSetup(t, directory)
  const progressDirectory = dirname(logFile)
  const progressFile = join(progressDirectory, 'root.json')
  const progressObservation = observeSetupProgress(t, progressFile)
  const { command, ready, release } = setupProofBarrier(directory)
  const decoded = decodeRegisteredInput(tool, validInput({ baseSha, proofCommands: ['true', command], proofTimeoutSeconds: 15 }))
  const execution = tool.execute(decoded, rootContext())

  try {
    await Promise.race([
      waitForGitBoundary(() => existsSync(ready), 'The second proof must reach the observation point'),
      execution.then(() => assert.fail('The wave ended before progress could be read')),
    ])
    const progress = await waitForProgressFile(progressFile)
    assert.equal(progress.gate.state, 'running')
    assert.doesNotMatch(JSON.stringify(progress), RESULT_TIMING_FIELDS, 'Result timings must not leak into live progress')
    assert.deepEqual(readdirSync(progressDirectory).filter((name) => !progressObservation.isProgressPath(join(progressDirectory, name))), [])
  } finally {
    writeFileSync(release, '')
    await execution
  }

  const result = JSON.parse((await execution).output)
  const timings: WaveTimings = result.timings
  assert.equal(result.status, 'completed')
  assert.ok(Number.isFinite(timings.totalMs) && timings.totalMs >= 0)
  assert.deepEqual(timings.phases.filter(({ phase }) => phase === 'gate-attempt').map(({ outcome }) => outcome), ['success', 'success'])
  assertSetupProgressWrites(progressObservation)
  assert.equal(existsSync(progressFile), false)
  assert.deepEqual(readdirSync(progressDirectory), [], 'No progress files must remain after completion')
})

test('registered wave selects a wider wave without exceeding hard slots', { timeout: 10000 }, async (t) => {
  const { directory, baseSha } = gitFixture((cleanup) => t.after(cleanup))
  const bothWaiting = Promise.withResolvers<void>()
  const thirdQueued = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let active = 0
  let peak = 0
  let reservations = 0
  const { api, tools, calls } = createFakeApi({
    directory,
    replies: (prompt) => prompt.includes('## Task under review') ? PASS_REPLY : DONE_REPLY,
    wait: async () => {
      active += 1
      peak = Math.max(peak, active)
      if (active === 2) bothWaiting.resolve()
      await release.promise
      active -= 1
    },
  })
  const semaphore = createSlotSemaphore(2, async () => {
    reservations += 1
    return true
  })
  const acquisitions: string[] = []
  const acquire = semaphore.acquire
  semaphore.acquire = (sessionID, callID, signal) => {
    acquisitions.push(callID)
    const waiting = acquire(sessionID, callID, signal)
    if (callID === 'T3:implement:0') thirdQueued.resolve()
    return waiting
  }
  await registerImplementWave({
    api, semaphore, prompts: await readPromptTemplates(PROMPT_TEMPLATE_DIRECTORY),
    runGate, progressDirectory: createProgressDirectory(), maxWaveSize: 2,
  }, buildImplementWaveSchemas(Schema as unknown as SchemaModule))
  const [first] = validInput().tasks as object[]
  const tasks = ['T1', 'T2', 'T3'].map((id) => ({ ...first, id, writes: [`src/${id}.ts`] }))
  const decoded = decodeRegisteredInput(tools[0], validInput({
    baseSha, tasks, models: { standard: 'openai/hard' }, proofCommands: [], maxWaveSize: 3,
  }))
  assert.equal((decoded as { maxWaveSize: number }).maxWaveSize, 3)
  const execution = tools[0].execute(decoded, rootContext())
  try {
    await Promise.race([
      Promise.all([bothWaiting.promise, thirdQueued.promise]),
      sleep(3000, undefined, { ref: false }).then(() => assert.fail('Three tasks must reach the two-slot barrier')),
    ])
    assert.equal(reservations, 2, 'The third task must not reserve a hard slot while two peers are waiting')
    assert.equal(calls.filter((call) => call.method === 'session.create').length, 2)
  } finally {
    release.resolve()
    await execution
  }
  const result = JSON.parse((await execution).output)

  assert.deepEqual(result.wave, ['T1', 'T2', 'T3'])
  assert.deepEqual(result.remaining, [])
  assert.ok(acquisitions.includes('T3:implement:0'))
  assert.equal(peak, 2)
  assert.equal(result.tasks.T3.state, 'verified')
})

test('registered wave rejects invalid widths before effects', async (t) => {
  const { tool, directory, baseSha, calls } = await registeredToolFor(t)
  const [task] = validInput().tasks as object[]
  const marker = 'printf unexpected > shell-marker'
  for (const maxWaveSize of [0, -1, 11, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null]) {
    const input = validInput({ baseSha, tasks: [{ ...task, checks: [marker] }], proofCommands: [marker], maxWaveSize })
    if (typeof maxWaveSize !== 'number') assert.throws(() => decodeRegisteredInput(tool, input))
    const decoded = typeof maxWaveSize === 'number' ? decodeRegisteredInput(tool, input) : input
    const result = JSON.parse((await tool.execute(decoded, rootContext())).output)
    assert.equal(result.status, 'invalid-args', String(maxWaveSize))
    assert.match(result.problem, /^args\.maxWaveSize must be an integer from 1 to 10/)
  }
  assert.deepEqual(calls, [])
  assert.equal(existsSync(join(directory, 'shell-marker')), false)
})

test('registered wave preserves the configured default and accepts both width boundaries', async () => {
  const fixture = createDependencies({ replies: (prompt) => prompt.includes('## Task under review') ? PASS_REPLY : DONE_REPLY })
  await registerImplementWave(
    { ...fixture.dependencies, maxWaveSize: 3 },
    buildImplementWaveSchemas(Schema as unknown as SchemaModule),
  )
  const [first] = validInput().tasks as object[]
  const tasks = Array.from({ length: 11 }, (_, index) => {
    const id = `T${index + 1}`
    return { ...first, id, writes: [`src/${id}.ts`] }
  })
  for (const [width, expected] of [[undefined, 3], [1, 1], [10, 10]] as const) {
    const input = validInput({ tasks, proofCommands: [], ...(width === undefined ? {} : { maxWaveSize: width }) })
    const decoded = decodeRegisteredInput(fixture.tools[0], input)
    const result = JSON.parse((await fixture.tools[0].execute(decoded, rootContext())).output)
    assert.equal(result.wave.length, expected, String(width))
    assert.equal(result.remaining.length, tasks.length - expected, String(width))
    assert.equal(result.status, 'completed', String(width))
  }
})

function inputWithoutProof(overrides: Record<string, unknown>): Record<string, unknown> {
  const { proofCommands, ...input } = validInput()
  return { ...input, ...overrides }
}

function waitForProofMarker(pattern: string, file: string = 'src/T1.ts'): string {
  return `(attempts=0; until grep -qs '${pattern}' '${file}'; do [ "$attempts" -lt 100 ] || exit 9; attempts=$((attempts + 1)); sleep 0.02; done)`
}

test('registered wave timing uses wall elapsed time when children overlap', { timeout: 5000 }, async (t) => {
  let now = 100
  t.mock.method(performance, 'now', (): number => now)
  const bothWaiting = Promise.withResolvers<void>()
  const firstReleased = Promise.withResolvers<void>()
  const secondReleased = Promise.withResolvers<void>()
  const firstReviewWaiting = Promise.withResolvers<void>()
  let waiting = 0
  const wait = (id: string): Promise<void> => {
    if (id === 'child-3') firstReviewWaiting.resolve()
    if (id !== 'child-1' && id !== 'child-2') return Promise.resolve()
    waiting += 1
    if (waiting === 2) bothWaiting.resolve()
    return id === 'child-1' ? firstReleased.promise : secondReleased.promise
  }
  t.after(() => { firstReleased.resolve(); secondReleased.resolve() })
  const { tool, baseSha } = await registeredToolFor(
    t, (prompt) => prompt.includes('## Task under review') ? PASS_REPLY : DONE_REPLY, wait,
  )
  const input = twoTaskInput(baseSha, { proofCommands: [] })
  const [first, second] = input.tasks as object[]
  const check = 'printf private-check-output'
  const decoded = decodeRegisteredInput(tool, { ...input, tasks: [{ ...first, checks: [check] }, second] })
  const execution = tool.execute(decoded, rootContext())
  await bothWaiting.promise
  now = 120
  firstReleased.resolve()
  await firstReviewWaiting.promise
  now = 135
  secondReleased.resolve()
  const output = await execution
  const result = JSON.parse(output.output)
  const timings: WaveTimings = result.timings

  assert.equal(output.metadata.status, 'completed')
  assert.equal(output.content, output.output)
  assert.equal(timings.totalMs, 35)
  const implementations = timings.phases.flatMap((span) =>
    span.phase === 'child' && span.childPhase === 'implement' ? [span.durationMs] : [],
  )
  assert.deepEqual(implementations.toSorted((first, second) => first - second), [20, 35])
  assert.deepEqual(timings.phases.flatMap((span) => span.phase === 'review-evidence' ? [`${span.taskID}:${span.round}:${span.outcome}`] : []), [
    'T1:0:success', 'T2:0:success',
  ])
  assert.equal(result.tasks.T1.checks[0].commands[0].outputTail, 'private-check-output')
  assert.doesNotMatch(JSON.stringify(timings), /private-check-output/)
})

test('registered child timing marks rejected implementation reports as failures', async (t): Promise<void> => {
  const report = { summary: 'cannot proceed', tddEvidence: [], concerns: [], environmentFailures: [] }
  const { tool, baseSha } = await registeredToolFor(t, (prompt): string => {
    if (prompt.includes('## Task under review')) return fenced({ verdict: 'FAIL', findings: ['correct this'] })
    if (prompt.includes('\nId: T1\n')) return fenced({ ...report, status: 'NEEDS_CONTEXT' })
    if (prompt.includes('## Correction round')) return fenced({ ...report, status: 'BLOCKED' })
    return DONE_REPLY
  })
  const input = decodeRegisteredInput(tool, twoTaskInput(baseSha, { proofCommands: [] }))
  const result = JSON.parse((await tool.execute(input, rootContext())).output)
  const timings: WaveTimings = result.timings

  assert.equal(result.tasks.T1.reason, 'implementer returned NEEDS_CONTEXT')
  assert.equal(result.tasks.T2.reason, 'implementer returned BLOCKED')
  assert.deepEqual(timings.phases.flatMap((span) => span.phase === 'child' && span.childPhase !== 'review'
    ? [`${span.taskID}:${span.round}:${span.childPhase}:${span.outcome}`]
    : []).sort(), ['T1:0:implement:failure', 'T2:0:implement:success', 'T2:1:correct:failure'])
})

test('registered review timing distinguishes a rejected verdict from failed transport', async (t) => {
  const rejected = fenced({ verdict: 'FAIL', findings: ['correct this'] })
  let isFirstWaitForCorrectionReview = true
  const { tool, baseSha } = await registeredToolFor(
    t, (prompt) => prompt.includes('## Task under review') ? rejected : DONE_REPLY,
    (id): Promise<void> => {
      if (id !== 'child-3' || !isFirstWaitForCorrectionReview) return Promise.resolve()
      isFirstWaitForCorrectionReview = false
      return Promise.reject(new Error('review connection lost'))
    },
  )
  const output = await tool.execute(decodeRegisteredInput(tool, validInput({ baseSha, proofCommands: [] })), rootContext())
  const result = JSON.parse(output.output)
  const timings: WaveTimings = result.timings
  const reviews = timings.phases.filter((span) => span.phase === 'child' && span.childPhase === 'review')

  assert.equal(result.tasks.T1.state, 'blocked')
  assert.equal(result.tasks.T1.reason, 'session-error: review connection lost')
  assert.deepEqual(result.tasks.T1.reviews, [{ verdict: 'FAIL', findings: ['correct this'] }])
  assert.deepEqual(reviews.map(({ startMs, durationMs, ...identity }) => identity), [
    { taskID: 'T1', round: 0, phase: 'child', childPhase: 'review', outcome: 'failure', failureKind: 'review-verdict' },
    { taskID: 'T1', round: 1, phase: 'child', childPhase: 'review', outcome: 'failure' },
  ])
})

for (const { label, reply, expectedVerdict } of [
  { label: 'an invalid report', reply: fenced({ verdict: 'PASS' }), expectedVerdict: { verdict: 'FAIL', findings: ['The reviewer returned no valid verdict.'] } },
  { label: 'an unknown verdict', reply: fenced({ verdict: 'UNKNOWN', findings: ['correct this'] }), expectedVerdict: { verdict: 'FAIL', findings: ['The reviewer returned no valid verdict.'] } },
]) {
  test(`registered review timing marks ${label} as a rejected verdict`, async (t): Promise<void> => {
    let reviewCount = 0
    const { tool, baseSha } = await registeredToolFor(t, (prompt): string => {
      if (!prompt.includes('## Task under review')) return DONE_REPLY
      return reviewCount++ === 0 ? reply : PASS_REPLY
    })
    const output = await tool.execute(decodeRegisteredInput(tool, validInput({ baseSha, proofCommands: [] })), rootContext())
    const result = JSON.parse(output.output)
    const timings: WaveTimings = result.timings

    assert.equal(result.tasks.T1.state, 'verified')
    assert.equal(result.tasks.T1.rounds, 1)
    assert.deepEqual(result.tasks.T1.reviews, [expectedVerdict, { verdict: 'PASS', findings: [] }])
    assert.deepEqual(timings.phases.flatMap((span) =>
      span.phase === 'child' && span.childPhase === 'review'
        ? [{ round: span.round, outcome: span.outcome, failureKind: span.failureKind }]
        : [],
    ), [
      { round: 0, outcome: 'failure', failureKind: 'review-verdict' },
      { round: 1, outcome: 'success', failureKind: undefined },
    ])
  })
}

test('the registered implement_wave tool marks only overly deep latest TDD evidence as omitted', async (t) => {
  const depth = 10_000
  const evidence = `${'['.repeat(depth)}0${']'.repeat(depth)}`
  const report = { status: 'DONE_WITH_CONCERNS', summary: 'corrected', concerns: ['follow-up'], environmentFailures: ['initial timeout'] }
  const correctionReply = `\`\`\`json\n${JSON.stringify(report).slice(0, -1)},"tddEvidence":${evidence}}\n\`\`\``
  const siblingEvidence = { red: ['previous failure'], green: 'x'.repeat(9000) }
  const siblingReport = { status: 'DONE', summary: 'sibling', tddEvidence: siblingEvidence, concerns: [], environmentFailures: [] }
  const { tool, baseSha } = await registeredToolFor(t, (prompt) => {
    if (prompt.includes('## Task under review')) return PASS_REPLY
    if (prompt.includes('\nId: T2\n')) return fenced(siblingReport)
    return prompt.includes('## Correction round') ? correctionReply : DONE_REPLY
  })
  const input = twoTaskInput(baseSha, { proofCommands: ['printf proved'] })
  const [task, sibling] = input.tasks as object[]
  const check = 'grep -qs "^corrected$" src/T1.ts || { printf "corrected\\n" >> src/T1.ts; printf "needs correction"; exit 1; }; printf "correction verified"'
  const decoded = decodeRegisteredInput(tool, { ...input, tasks: [{ ...task, checks: [check] }, sibling] })

  const execution = tool.execute(decoded, rootContext())
  await assert.doesNotReject(execution)
  const output = await execution
  const result = JSON.parse(output.output)

  const { tddEvidence, ...returnedReport } = result.tasks.T1.report
  assert.equal(tddEvidence.omitted, true)
  assert.match(tddEvidence.reason, /nesting.*serialisation limit.*Use a shallower evidence structure/)
  assert.deepEqual(returnedReport, report)
  assert.deepEqual(result.tasks.T2.report, siblingReport)
  assert.equal(output.content, output.output)
  assert.equal(output.output, JSON.stringify(result, null, 2))
  assert.equal(output.metadata.status, 'completed')
  assert.equal(result.status, 'completed')
  assert.equal(result.tasks.T1.state, 'verified')
  assert.deepEqual(result.tasks.T1.reviews, [{ verdict: 'PASS', findings: [] }])
  assert.deepEqual(result.tasks.T1.checks, [
    { passed: false, commands: [{ command: check, exitCode: 1, outputTail: 'needs correction' }] },
    { passed: true, commands: [{ command: check, exitCode: 0, outputTail: 'correction verified' }] },
  ])
  assert.deepEqual(result.tasks.T1.priorTddEvidence.map(({ evidence }: { evidence: string }) => JSON.parse(evidence)), ['red to green'])
  assert.equal(result.gate.passed, true)
  assert.deepEqual(result.gate.commands, [{ command: 'printf proved', exitCode: 0, outputTail: 'proved' }])
})

async function executeUnsafeRegisteredCheck(
  t: TestContext, tool: ToolDefinition, directory: string, input: unknown, command: string,
): Promise<ImplementWaveOutput> {
  const leaderExited = Promise.withResolvers<void>()
  const descendantReady = Promise.withResolvers<string>()
  const deadline = Promise.withResolvers<() => void>()
  const spawn = childProcess.spawn
  const schedule = globalThis.setTimeout
  const realNow = performance.now.bind(performance)
  const controller = new AbortController()
  let deadlinePending = false
  let expiredNow: number | undefined
  let checkChild: ChildProcess | undefined
  let control: Duplex | undefined
  let checkClosed = false
  t.mock.method(performance, 'now', (): number => expiredNow ?? realNow())
  t.mock.method(childProcess, 'spawn', (file: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
    const isCheck = file === 'sh' && args[1] === command
    if (isCheck) {
      assert.equal(realpathSync(String(options.cwd)), realpathSync(directory))
    }
    const child = spawn(file, args, isCheck ? { ...options, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] } : options)
    if (isCheck) {
      const pipe = child.stdio[3]
      assert.ok(pipe instanceof Duplex)
      checkChild = child
      control = pipe
      pipe.once('data', (chunk: Buffer): void => descendantReady.resolve(chunk.toString()))
      deadlinePending = true
      child.once('exit', (): void => leaderExited.resolve())
      child.once('close', (): void => { checkClosed = true })
    }
    return child
  })
  syncBuiltinESMExports()
  t.after((): void => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]): NodeJS.Timeout => {
    const timer = schedule(callback, delay, ...args)
    if (deadlinePending) {
      deadlinePending = false
      deadline.resolve((): void => {
        clearTimeout(timer)
        expiredNow = realNow() + 5000
        try { callback(...args) } finally { expiredNow = undefined }
      })
    }
    return timer
  })
  const execution = tool.execute(input, { ...rootContext(), signal: controller.signal })
  const settled = execution.then((output) => ({ output }), (error: unknown) => ({ error }))
  try {
    await Promise.race([
      leaderExited.promise,
      settled.then((): never => assert.fail('The check must exit its leader before the wave settles')),
      sleep(5000, undefined, { ref: false }).then((): never => assert.fail('The check leader did not exit')),
    ])
    assert.equal(existsSync(join(directory, '.git/check-started')), true)
    assert.equal(await Promise.race([
      descendantReady.promise,
      settled.then((): never => assert.fail('The descendant must be ready before the wave settles')),
      sleep(5000, undefined, { ref: false }).then((): never => assert.fail('The descendant did not become ready')),
    ]), 'descendant-ready')
    assert.equal(checkChild?.exitCode, 0, 'The check leader must exit successfully')
    assert.equal(checkClosed, false, 'The descendant must keep the check output open')
    assert.equal(control?.writableEnded, false, 'The descendant must remain blocked on the control pipe')
    const watchdog = new AbortController()
    let expire: () => void
    try {
      expire = await Promise.race([
        deadline.promise,
        settled.then((): never => assert.fail('The check deadline must be captured before the wave settles')),
        sleep(5000, undefined, { ref: false, signal: watchdog.signal })
          .then((): never => assert.fail('The check deadline was not captured')),
      ])
    } finally {
      watchdog.abort()
    }
    expire()
    await settled
    await assert.doesNotReject(execution, 'The registered tool must return a structured abort instead of a serialisation error')
    return await execution
  } finally {
    control?.end()
    controller.abort()
    await settled
  }
}

test('the registered tool preserves an unsafe check abort when concerns exceed the serialisation depth', async (t): Promise<void> => {
  const depth = 12_000
  const concerns = `${'['.repeat(depth)}0${']'.repeat(depth)}`
  const report = { status: 'DONE', summary: 'readable summary', tddEvidence: 'readable evidence', environmentFailures: ['readable failure'], extra: 'readable extra' }
  const reply = `\`\`\`json\n${JSON.stringify(report).slice(0, -1)},"concerns":${concerns}}\n\`\`\``
  const { tool, directory, baseSha } = await registeredToolFor(t, [reply])
  const [task] = validInput().tasks as object[]
  const command = '(printf descendant-ready >&3; IFS= read -r ignored <&3 || :) & printf inherited; : > .git/check-started'
  const input = decodeRegisteredInput(tool, validInput({
    baseSha, tasks: [{ ...task, checks: [command] }], checkTimeoutSeconds: 5, proofCommands: [],
  }))

  const output = await executeUnsafeRegisteredCheck(t, tool, directory, input, command)
  const result = JSON.parse(output.output)

  assert.equal(output.metadata.status, 'aborted')
  assert.equal(output.content, output.output)
  assert.equal(result.status, 'aborted')
  assert.equal(result.rootAgentSwitch, 'already-build')
  assert.equal(result.reason, 'shell-cleanup-unconfirmed')
  assert.equal(result.gate, null)
  assert.equal(result.tasks.T1.checks[0].passed, false)
  assert.equal(result.tasks.T1.checks[0].commands[0].command, command)
  assert.equal(result.tasks.T1.checks[0].commands[0].exitCode, null)
  assert.equal(result.tasks.T1.checks[0].commands[0].outputTail, 'inherited')
  assert.equal(result.tasks.T1.checks[0].commands[0].reason, 'shell-cleanup-unconfirmed')
  const { concerns: omitted, ...readable } = result.tasks.T1.report
  assert.equal(omitted.omitted, true)
  assert.match(omitted.reason, /nesting.*serialisation limit/)
  assert.deepEqual(readable, report)
  const timings: WaveTimings = result.timings
  assert.ok(Number.isFinite(timings.totalMs) && timings.totalMs >= 0)
  assert.ok(timings.phases.some((span) => span.phase === 'check-attempt' && span.outcome === 'shell-cleanup-unconfirmed' && span.durationMs >= 0))
})

test('the registered tool omits every overly deep report field while retaining readable sibling reports', async (t): Promise<void> => {
  isolateSetupGitEnvironment(t)
  const depth = 12_000
  const deep = `${'['.repeat(depth)}0${']'.repeat(depth)}`
  const report = { status: 'DONE', summary: 'latest', concerns: ['readable'], environmentFailures: [], note: 'readable extra' }
  const reply = `\`\`\`json\n${JSON.stringify(report).slice(0, -1)},"tddEvidence":${deep},"extraDeep":${deep},"__proto__":{"value":"own field"}}\n\`\`\``
  const sibling = { status: 'DONE', summary: 'sibling', tddEvidence: 'sibling evidence', concerns: [], environmentFailures: [], extra: 'sibling extra' }
  const peerReachedReview = Promise.withResolvers<void>()
  const { tool, directory, baseSha } = await registeredToolFor(t, (prompt): string => {
    if (prompt.includes('## Task under review')) return PASS_REPLY
    return prompt.includes('\nId: T2\n') ? fenced(sibling) : reply
  }, (id): Promise<void> => {
    if (id === 'child-1') return peerReachedReview.promise
    if (id === 'child-3') peerReachedReview.resolve()
    return Promise.resolve()
  })
  const [task, peer] = twoTaskInput(baseSha).tasks as object[]
  const command = '(printf descendant-ready >&3; IFS= read -r ignored <&3 || :) & printf inherited; : > .git/check-started'
  const input = decodeRegisteredInput(tool, twoTaskInput(baseSha, {
    tasks: [{ ...task, checks: [command] }, peer], checkTimeoutSeconds: 5, proofCommands: [],
  }))

  const output = await executeUnsafeRegisteredCheck(t, tool, directory, input, command)
  const result = JSON.parse(output.output)
  const { tddEvidence, extraDeep, ...readable } = result.tasks.T1.report

  assert.equal(result.status, 'aborted')
  assert.equal(result.reason, 'shell-cleanup-unconfirmed')
  assert.deepEqual(tddEvidence, {
    omitted: true,
    reason: 'TDD evidence nesting exceeds the JSON serialisation limit. Use a shallower evidence structure.',
  })
  assert.equal(extraDeep.omitted, true)
  assert.match(extraDeep.reason, /nesting.*serialisation limit/)
  assert.equal(Object.hasOwn(readable, '__proto__'), true)
  assert.deepEqual(readable.__proto__, { value: 'own field' })
  assert.deepEqual(Object.fromEntries(Object.entries(readable).filter(([field]) => field !== '__proto__')), report)
  assert.deepEqual(result.tasks.T2.report, sibling)
})

test('the registered implement_wave tool verifies a wave with staged proofs', async (t) => {
  const { tool, baseSha } = await registeredToolFor(t)
  const [task] = validInput().tasks as object[]
  const check = 'printf checked'
  const waitForPid = (proof: 'first' | 'peer'): string =>
    `${waitForProofMarker(`^${proof} [1-9][0-9]*$`)} || exit 9`
  const first = `${waitForPid('peer')}; printf "first %s\\n" "$$" >> src/T1.ts; sleep 0.2; printf first`
  const peer = `printf "peer %s\\n" "$$" > src/T1.ts; ${waitForPid('first')}; sleep 0.4; printf peer`
  const next = [
    waitForPid('first'),
    '{ read -r peer_label peer_pid && read -r first_label first_pid; } < src/T1.ts || exit 10',
    'if kill -0 "$peer_pid" 2>/dev/null || kill -0 "$first_pid" 2>/dev/null; then printf "An earlier proof is still running"; exit 11; fi',
    'printf next',
  ].join('; ')
  const input = inputWithoutProof({ baseSha, tasks: [{ ...task, checks: [check] }], proofStages: [[first, peer], [next]] })
  let decoded: unknown
  assert.doesNotThrow(() => { decoded = decodeRegisteredInput(tool, input) }, 'The registered schema must accept staged proofs without proofCommands')

  const output = await tool.execute(decoded, rootContext())
  const result = JSON.parse(output.output)

  assert.equal(output.metadata.status, 'completed', result.gate?.commands[2]?.outputTail)
  assert.equal(result.tasks.T1.state, 'verified')
  assert.deepEqual(result.tasks.T1.reviews, [{ verdict: 'PASS', findings: [] }])
  assert.deepEqual(result.tasks.T1.checks, [{ passed: true, commands: [{ command: check, exitCode: 0, outputTail: 'checked' }] }])
  assert.deepEqual(result.gate.commands, [
    { command: first, exitCode: 0, outputTail: 'first' },
    { command: peer, exitCode: 0, outputTail: 'peer' },
    { command: next, exitCode: 0, outputTail: 'next' },
  ])
})

test('the registered implement_wave tool aborts with the final HEAD after staged proofs', async (t) => {
  const inheritedGitEnvironment = Object.entries(process.env).filter(([name]) => name.startsWith('GIT_'))
  t.after(() => {
    delete process.env.GIT_CONFIG_GLOBAL
    delete process.env.GIT_CONFIG_NOSYSTEM
    Object.assign(process.env, Object.fromEntries(inheritedGitEnvironment))
  })
  for (const [name] of inheritedGitEnvironment) delete process.env[name]
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  const { tool, directory, baseSha, git } = await registeredToolFor(t)
  const quotedFixturePath = `'${realpathSync(directory).replaceAll("'", "'\\''")}'`
  const requireFixture = `test "$(pwd -P)" = ${quotedFixturePath} || { printf 'Proof must run in its fixture\\n' >&2; exit 8; }`
  const firstPid = '.git/first-proof-pid'
  const peerReady = '.git/peer-proof-ready'
  const first = [
    requireFixture,
    `printf "%s\\n" "$$" > ${firstPid} || exit 9`,
    `${waitForProofMarker('^ready$', peerReady)} || exit 9`,
    'exit 0',
  ].join('; ')
  const peer = [
    requireFixture,
    `${waitForProofMarker('^[1-9][0-9]*$', firstPid)} || exit 9`,
    `read -r first_pid < ${firstPid} || exit 9`,
    'kill -0 "$first_pid" 2>/dev/null || { printf "First proof is not running\\n" >&2; exit 9; }',
    `printf "ready\\n" > ${peerReady} || exit 9`,
    'attempts=0; while kill -0 "$first_pid" 2>/dev/null; do [ "$attempts" -lt 100 ] || { printf "First proof did not exit\\n" >&2; exit 9; }; attempts=$((attempts + 1)); sleep 0.02; done',
    `env -i "PATH=$PATH" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C ${quotedFixturePath} --git-dir=.git --work-tree=. -c user.name="Wave Test" -c user.email=wave@example.test commit --allow-empty -qm "Peer proof" || exit 10`,
  ].join('; ')
  const decoded = decodeRegisteredInput(tool, inputWithoutProof({ baseSha, proofStages: [[first, peer]] }))

  const result = JSON.parse((await tool.execute(decoded, rootContext())).output)
  const headSha = git('rev-parse', 'HEAD')

  assert.deepEqual(result.gate.commands.map(({ exitCode }: { exitCode: number | null }) => exitCode), [0, 0], 'Both staged proofs must finish successfully')
  assert.notEqual(headSha, baseSha, 'The peer proof must move the fixture HEAD')
  assert.equal(result.status, 'aborted', 'The wave must abort when a staged peer moves HEAD')
  assert.equal(result.gate.headSha, headSha)
})

const WRITE_SHELL_MARKER = 'printf unexpected > shell-marker'

async function assertRegisteredProofRejection(
  t: TestContext,
  proof: Record<string, unknown>,
  problem: RegExp,
  schemaProblem?: RegExp,
): Promise<void> {
  const { tool, directory, baseSha, calls } = await registeredToolFor(t)
  const [task] = validInput().tasks as object[]
  const input = inputWithoutProof({ baseSha, tasks: [{ ...task, checks: [WRITE_SHELL_MARKER] }], ...proof })

  if (schemaProblem !== undefined) assert.throws(() => decodeRegisteredInput(tool, input), schemaProblem)
  const decoded = schemaProblem === undefined ? decodeRegisteredInput(tool, input) : input
  const output = await tool.execute(decoded, rootContext())
  const result = JSON.parse(output.output)

  assert.equal(result.status, 'invalid-args', 'The planner must reject the proof plan before starting the wave')
  assert.match(result.problem, problem)
  assert.deepEqual(calls, [])
  assert.equal(existsSync(join(directory, 'shell-marker')), false)
}

for (const { name, proof } of [
  { name: 'both proof forms', proof: { proofCommands: ['true'], proofStages: [['true']] } },
  { name: 'neither proof form', proof: {} },
]) {
  test(`the registered implement_wave tool rejects ${name} before effects`, async (t) => {
    await assertRegisteredProofRejection(t, proof, /Pass exactly one of args\.proofCommands or args\.proofStages/)
  })
}

test('the registered implement_wave tool rejects an empty staged plan before effects', async (t) => {
  await assertRegisteredProofRejection(t, { proofStages: [] }, /args\.proofStages must contain at least one stage/)
})

test('the registered implement_wave tool rejects an empty proof stage before effects', async (t) => {
  await assertRegisteredProofRejection(t, { proofStages: [['true'], []] }, /args\.proofStages\[1\] must contain at least one command/)
})

test('the registered implement_wave tool rejects a blank staged command before effects', async (t) => {
  await assertRegisteredProofRejection(t, { proofStages: [['true', ' \n\t']] }, /args\.proofStages\[0\]\[1\] must not be blank/)
})

test('the registered implement_wave tool rejects a staged command containing a NUL byte before effects', async (t) => {
  await assertRegisteredProofRejection(
    t,
    { proofStages: [[WRITE_SHELL_MARKER], ['true', 'printf bad\0command']] },
    /args\.proofStages\[1\]\[1\] must not contain a NUL byte/,
  )
})

test('the registered implement_wave tool pinpoints a non-string staged command', async (t) => {
  await assertRegisteredProofRejection(
    t,
    { proofStages: [['true'], ['true', 5]] },
    /args\.proofStages\[1\]\[1\] must be a command string/,
    /Expected string, got 5\s+at \["proofStages"\]\[1\]\[1\]/,
  )
})

test('the registered implement_wave tool rejects a non-array staged plan before effects', async (t) => {
  await assertRegisteredProofRejection(
    t,
    { proofStages: WRITE_SHELL_MARKER },
    /args\.proofStages must be an array of string arrays/,
    /at \["proofStages"\]$/,
  )
})

test('the registered implement_wave tool rejects a non-array proof stage before effects', async (t) => {
  await assertRegisteredProofRejection(
    t,
    { proofStages: [[WRITE_SHELL_MARKER], 'true'] },
    /args\.proofStages\[1\] must be an array of command strings/,
    /at \["proofStages"\]\[1\]$/,
  )
})

test('the registered implement_wave tool rejects a non-string legacy proof before effects', async (t) => {
  await assertRegisteredProofRejection(
    t,
    { proofCommands: [WRITE_SHELL_MARKER, 5] },
    /args\.proofCommands must be an array of strings/,
    /Expected string, got 5\s+at \["proofCommands"\]\[1\]/,
  )
})

test('the registered implement_wave tool verifies a wave with an empty legacy proof list', async (t) => {
  const { tool, baseSha } = await registeredToolFor(t)
  const decoded = decodeRegisteredInput(tool, validInput({ baseSha, proofCommands: [] }))

  const output = await tool.execute(decoded, rootContext())
  const result = JSON.parse(output.output)

  assert.equal(result.tasks.T1.state, 'verified')
  assert.deepEqual(result.gate.commands, [])
})

test('the registered implement_wave tool continues legacy serial proofs after a normal failure', async (t) => {
  const { tool, directory, baseSha } = await registeredToolFor(t)
  const first = [
    'printf "first %s\\n" "$$" > src/T1.ts',
    `${waitForProofMarker('^next checked$')} || :`,
    'printf "first leaving\\n" >> src/T1.ts',
    'printf failed',
    'exit 7',
  ].join('; ')
  const next = [
    `${waitForProofMarker('^first [1-9][0-9]*$')} || exit 9`,
    'read -r first_label first_pid < src/T1.ts || exit 10',
    'printf "next started\\n" >> src/T1.ts',
    'first_running=0; kill -0 "$first_pid" 2>/dev/null && first_running=1',
    'printf "next checked\\n" >> src/T1.ts',
    'if [ "$first_running" -eq 1 ]; then printf "The first legacy proof is still running"; exit 11; fi',
    'printf continued',
  ].join('; ')
  const blank = ' \t'
  const decoded = decodeRegisteredInput(tool, validInput({ baseSha, proofCommands: [first, next, blank] }))

  const output = await tool.execute(decoded, rootContext())
  const result = JSON.parse(output.output)

  assert.equal(output.metadata.status, 'gate-failed')
  assert.equal(result.tasks.T1.state, 'reviewed')
  assert.deepEqual(result.gate.commands, [
    { command: first, exitCode: 7, outputTail: 'failed' },
    { command: next, exitCode: 0, outputTail: 'continued' },
    { command: blank, exitCode: 0, outputTail: '' },
  ])
  const proofMarkers = await readFile(join(directory, 'src/T1.ts'), 'utf8')
  assert.match(proofMarkers, /^first leaving\nnext started$/m, 'The next proof started before the first reached its exit')
  const timings: WaveTimings = result.timings
  const gateTimings = timings.phases.filter(({ phase }) => phase.startsWith('gate-'))
  assert.deepEqual(gateTimings.map(({ startMs, durationMs, ...identity }) => identity), [
    { phase: 'gate-shell', outcome: 'failure' },
    { phase: 'gate-attempt', commandIndex: 0, attempt: 1, outcome: 'failure' },
    { phase: 'gate-attempt', commandIndex: 1, attempt: 1, outcome: 'success' },
    { phase: 'gate-attempt', commandIndex: 2, attempt: 1, outcome: 'success' },
    { phase: 'gate-git', mode: 'ordinary', outcome: 'success' },
  ])
  for (const span of gateTimings) {
    assert.ok(span.startMs >= 0 && span.durationMs >= 0 && span.startMs + span.durationMs <= timings.totalMs)
  }
  assert.doesNotMatch(JSON.stringify(timings), /printf|continued|next checked/)
})

test('the default export is the implementer plugin', () => {
  assert.equal(implementerPlugin.id, 'implementer')
  assert.equal(typeof implementerPlugin.setup, 'function')
})

test('executeImplementWave sends child sessions the implementer template from the dependencies', async () => {
  const { calls } = await runWaveToResult({ replies: [DONE_REPLY, PASS_REPLY] })

  const firstPrompt = calls.find((call) => call.method === 'session.prompt')?.args as { text: string }
  assert.match(firstPrompt.text, /TEMPLATE IMPLEMENTER/)
})

test('readPromptTemplates reads the implementer and reviewer templates of the subagent-driven-development skill', async () => {
  const templates = await readPromptTemplates(PROMPT_TEMPLATE_DIRECTORY)

  assert.match(templates.implementer, /^You are implementing Task N/)
  assert.match(templates.reviewer, /^You are reviewing an implementation/)
  assert.doesNotMatch(templates.implementer, /subagent\(\{/)
  assert.doesNotMatch(templates.reviewer, /subagent\(\{/)
})

test('readPromptTemplates rejects a template without a closed text block and says how to fix it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'templates-'))
  writeFileSync(join(directory, 'implementer-prompt.md'), '# Implementer\n\nNo block here.\n')
  writeFileSync(join(directory, 'reviewer-prompt.md'), '# Reviewer\n\nNo block here.\n')

  await assert.rejects(readPromptTemplates(directory), /has no closed text block holding the child prompt/)

  rmSync(directory, { recursive: true, force: true })
})

test('buildImplementWaveSchemas declares no prompts field in the tool input', () => {
  const fakeSchema = {
    Struct: (fields: Record<string, unknown>) => fields,
    String: 'string',
    Number: 'number',
    Array: (item: unknown) => [item],
    Record: (key: unknown, value: unknown) => ({ key, value }),
    optional: (schema: unknown) => ({ optional: schema }),
  }

  const { input } = buildImplementWaveSchemas(fakeSchema) as { input: Record<string, unknown> }

  assert.ok(Object.hasOwn(input, 'baseSha'))
  assert.equal(Object.hasOwn(input, 'prompts'), false)
})

test('executeImplementWave caps the wave at the configured maximum size', async () => {
  const base = (validInput().tasks as object[])[0]
  const input = validInput({ tasks: [base, { ...base, id: 'T2', writes: ['src/T2.ts'] }] })
  const fixture = createDependencies({ replies: [DONE_REPLY, PASS_REPLY] })

  const output = await executeImplementWave({ ...fixture.dependencies, maxWaveSize: 1 }, input, rootContext())
  const result = JSON.parse(output.output)

  assert.deepEqual(result.wave, ['T1'])
  assert.deepEqual(result.remaining, ['T2'])
})

test('executeImplementWave reads baseSha and dirtyAtBase from git when they are omitted', async (t) => {
  const { directory, baseSha } = gitFixture((cleanup) => t.after(cleanup))
  writeFileSync(join(directory, 'notes.txt'), 'dirty before the wave\n')
  const input = validInput()
  delete input.baseSha
  delete input.dirtyAtBase

  const { result, gateInputs } = await runWaveToResult({ directory, replies: [DONE_REPLY, PASS_REPLY] }, 'build', input)

  assert.equal(result.baseSha, baseSha)
  assert.equal(gateInputs[0]?.baseSha, baseSha)
})

test('executeImplementWave defaults the model of an alias tier', async () => {
  const input = validInput({ models: undefined, tasks: [{ ...(validInput().tasks as object[])[0], tier: 'easy' }] })

  const { result } = await runWaveToResult({ replies: [DONE_REPLY, PASS_REPLY] }, 'build', input)

  assert.notEqual(result.status, 'invalid-args')
})

test('executeImplementWave still rejects a tier that is not an alias and has no model', async () => {
  const { result, calls } = await runWaveToResult({}, 'build', validInput({ models: undefined }))

  assert.equal(result.status, 'invalid-args')
  assert.match(result.problem, /has no model in args.models/)
  assert.deepEqual(calls, [])
})

test('executeImplementWave asks for an explicit base when git cannot be read', async () => {
  const fixture = createDependencies()
  const dependencies = { ...fixture.dependencies, readWorkingBase: async () => { throw new Error('not a git repository') } }
  const input = validInput()
  delete input.baseSha

  const result = JSON.parse((await executeImplementWave(dependencies, input, rootContext())).output)

  assert.equal(result.status, 'invalid-args')
  assert.match(result.problem, /Pass both explicitly[\s\S]*not a git repository/)
  assert.equal(fixture.calls.some((call) => call.method === 'session.switchAgent'), false)
})
