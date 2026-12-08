import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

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
  type ImplementerApi,
  type SchemaModule,
  type ToolDefinition,
} from './index.ts'
import { runGate, type GateInput, type GateResult } from './gate.ts'
import type { WaveProgress } from './progress.ts'
import { createSlotSemaphore } from '../rate-guard/semaphore.ts'

interface RecordedCall {
  readonly method: string
  readonly args: unknown
}

interface FakeApiOptions {
  readonly failures?: Readonly<Record<string, string>>
  readonly replies?: readonly string[] | ((prompt: string) => string)
  readonly directory?: string | null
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
      wait: (input) => record('session.wait', input),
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

function delayGit(t: TestContext, matches: readonly string[], milliseconds: number): { started: string; finished: string } {
  const directory = mkdtempSync(join(tmpdir(), 'review-git-boundary-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', cwd: directory }).trim()
  const started = join(directory, 'started')
  const finished = join(directory, 'finished')
  const launcher = join(directory, 'git')
  writeFileSync(launcher, `#!${process.execPath}
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const delay = args.includes('src/T1.ts') && ${JSON.stringify(matches)}.some((flag) => args.includes(flag))
function run() {
  if (delay) fs.appendFileSync(${JSON.stringify(finished)}, 'finished\\n')
  const result = spawnSync(${JSON.stringify(git)}, args, { stdio: 'inherit' })
  process.exit(result.status ?? 2)
}
if (delay) {
  fs.appendFileSync(${JSON.stringify(started)}, 'started\\n')
  setTimeout(run, ${milliseconds})
} else {
  run()
}
`, { mode: 0o700 })
  const path = process.env.PATH
  process.env.PATH = `${directory}:${path}`
  t.after(() => { process.env.PATH = path })
  return { started, finished }
}

test('blocks only the task that exceeds the total collection deadline', async (t) => {
  const { directory, baseSha } = gitFixture((cleanup) => t.after(cleanup))
  delayGit(t, ['--cached'], 650)
  const { dependencies, calls } = createDependencies({ directory, replies: [DONE_REPLY, DONE_REPLY, PASS_REPLY, PASS_REPLY] })
  const slotCalls = semaphoreCalls(dependencies)

  const output = await executeImplementWave(dependencies, twoTaskInput(baseSha, { childTimeoutSeconds: 1 }), rootContext())
  const { tasks } = JSON.parse(output.output)

  assert.equal(tasks.T1.state, 'blocked')
  assert.match(tasks.T1.reason, /Review evidence.*timed out.*1 second/i)
  assert.equal(tasks.T2.state, 'verified')
  assert.deepEqual(slotCalls, ['T2:review:0'])
  assert.equal(calls.filter((call) => call.method === 'session.create').length, 3)
})

test('interrupts active Git collection on cancellation without queuing a review', async (t) => {
  const { directory, baseSha } = gitFixture((cleanup) => t.after(cleanup))
  const marker = delayGit(t, ['--cached'], 750)
  const controller = new AbortController()
  const { dependencies } = createDependencies({ directory, replies: [DONE_REPLY] })
  const slotCalls = semaphoreCalls(dependencies)
  const running = executeImplementWave(dependencies, validInput({ baseSha }), { ...rootContext(), signal: controller.signal })
  for (let attempt = 0; !existsSync(marker.started) && attempt < 100; attempt += 1) await sleep(10)
  assert.ok(existsSync(marker.started), 'Git must begin collecting before cancellation')

  controller.abort()
  const result = JSON.parse((await running).output)

  assert.equal(result.status, 'aborted')
  assert.equal(result.reason, 'cancelled')
  assert.equal(existsSync(marker.finished), false)
  assert.deepEqual(slotCalls, [])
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

  assert.equal(JSON.parse(output.output).tasks.T1.state, 'blocked')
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

async function registeredToolFor(t: TestContext, replies: FakeApiOptions['replies'] = [DONE_REPLY, PASS_REPLY]): Promise<{
  tool: ToolDefinition
  directory: string
  baseSha: string
  git: (...args: string[]) => string
  calls: readonly RecordedCall[]
}> {
  const { directory, baseSha, git } = gitFixture((cleanup) => t.after(cleanup))
  const { api, tools, calls } = createFakeApi({ directory, replies })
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

function inputWithoutProof(overrides: Record<string, unknown>): Record<string, unknown> {
  const { proofCommands, ...input } = validInput()
  return { ...input, ...overrides }
}

function waitForProofMarker(pattern: string, file: string = 'src/T1.ts'): string {
  return `(attempts=0; until grep -qs '${pattern}' '${file}'; do [ "$attempts" -lt 100 ] || exit 9; attempts=$((attempts + 1)); sleep 0.02; done)`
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
