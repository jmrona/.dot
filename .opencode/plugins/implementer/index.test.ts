import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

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
} from './index.ts'
import type { GateInput, GateResult } from './gate.ts'
import type { WaveProgress } from './progress.ts'
import { createSlotSemaphore } from '../rate-guard/semaphore.ts'

interface RecordedCall {
  readonly method: string
  readonly args: unknown
}

interface FakeApiOptions {
  readonly failures?: Readonly<Record<string, string>>
  readonly replies?: readonly string[]
  readonly directory?: string | null
}

interface RegisteredTool {
  readonly name: string
  readonly description: string
  readonly input: unknown
  readonly output: unknown
  readonly execute: (args: unknown, ctx: ImplementWaveContext) => Promise<unknown>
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
  const tools: RegisteredTool[] = []
  const replies = [...(options.replies ?? [])]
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
      prompt: (input) => record('session.prompt', input),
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
        callback({ add: (tool) => tools.push(tool as RegisteredTool) })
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
    execFileSync('git', args, { cwd: directory, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim()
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
  const { output } = await runWaveToResult({ replies: [DONE_REPLY, PASS_REPLY] })

  assert.equal(output.content, output.output)
  assert.equal(output.output, JSON.stringify(JSON.parse(output.output), null, 2))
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
