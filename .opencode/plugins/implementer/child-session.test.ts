import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createSlotSemaphore, type SlotSemaphore } from '../rate-guard/semaphore.ts'
import {
  createChildSessionRunner,
  extractLastJsonBlock,
  type ChildObservation,
  type ChildRunSpec,
  type ChildSessionApi,
  type ChildTerminal,
  type ContextMessage,
} from './child-session.ts'

interface RecordedCall {
  readonly method: string
  readonly args: unknown
}

interface FakeOptions {
  readonly failures?: Readonly<Record<string, string>>
  readonly waitNeverResolves?: boolean
  readonly context?: readonly ContextMessage[]
  readonly createReply?: Promise<{ id: string }>
  readonly promptReply?: Promise<void>
  readonly waitReply?: Promise<void>
}

const HARD_MODEL = 'openai/hard'
const CHILD_ID = 'child-1'

function reportMessage(text: string): ContextMessage {
  return { type: 'assistant', content: [{ type: 'text', text }] }
}

function jsonReport(value: unknown): readonly ContextMessage[] {
  return [reportMessage(`Done.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``)]
}

function createFakeApi(options: FakeOptions = {}): { api: ChildSessionApi; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const step = <T>(method: string, args: unknown, reply: Promise<T>): Promise<T> => {
    calls.push({ method, args })
    const failure = options.failures?.[method]
    return failure ? Promise.reject(new Error(failure)) : reply
  }
  const api: ChildSessionApi = {
    session: {
      create: (input) => step('create', input, options.createReply ?? Promise.resolve({ id: CHILD_ID })),
      prompt: (input) => step('prompt', input, options.promptReply ?? Promise.resolve()),
      wait: (input) =>
        options.waitNeverResolves
          ? (calls.push({ method: 'wait', args: input }), new Promise<never>(() => {}))
          : step('wait', input, options.waitReply ?? Promise.resolve()),
      context: (input) => step('context', input, Promise.resolve(options.context ?? jsonReport({ status: 'DONE' }))),
      interrupt: (input) => step('interrupt', input, Promise.resolve()),
    },
  }
  return { api, calls }
}

function createRunner(fake: { api: ChildSessionApi }, model = HARD_MODEL, timeoutSeconds = 5) {
  const semaphore = createSlotSemaphore(1, async () => true)
  const runner = createChildSessionRunner({ api: fake.api, semaphore, hardModel: model, timeoutSeconds })
  return { runner, semaphore }
}

function specFor(overrides: Partial<ChildRunSpec> = {}): ChildRunSpec {
  return {
    parentID: 'parent-1',
    agent: 'build',
    model: 'openai/routine',
    text: 'do the task',
    requiredFields: ['status'],
    slotKey: 'call-1',
    ...overrides,
  }
}

function methodsOf(calls: readonly RecordedCall[]): string[] {
  return calls.map((call) => call.method)
}

test('extractLastJsonBlock parses the last fenced json block', () => {
  const text = '```json\n{"a":1}\n```\ntext\n```json\n{"a":2}\n```'
  assert.deepEqual(extractLastJsonBlock(text), { a: 2 })
})

test('extractLastJsonBlock returns undefined when no block parses', () => {
  assert.equal(extractLastJsonBlock('```json\nnot json\n```'), undefined)
})

test('run creates the child from a provider/id model string', async () => {
  const fake = createFakeApi()
  await createRunner(fake).runner.run(specFor())
  assert.deepEqual(fake.calls[0], {
    method: 'create',
    args: { parentID: 'parent-1', agent: 'build', model: { providerID: 'openai', id: 'routine' } },
  })
})

test('run prompts then waits for the created child', async () => {
  const fake = createFakeApi()
  await createRunner(fake).runner.run(specFor())
  assert.deepEqual(fake.calls.slice(1, 3), [
    { method: 'prompt', args: { sessionID: CHILD_ID, text: 'do the task' } },
    { method: 'wait', args: { sessionID: CHILD_ID } },
  ])
})

test('run continues an existing child session without creating one', async () => {
  const fake = createFakeApi()
  const created: string[] = []
  const result = await createRunner(fake).runner.run(specFor({ resumeSessionID: 'earlier', onSessionCreated: (id) => created.push(id) }))
  assert.deepEqual(methodsOf(fake.calls), ['prompt', 'wait', 'context'])
  assert.deepEqual(fake.calls[0], { method: 'prompt', args: { sessionID: 'earlier', text: 'do the task' } })
  assert.deepEqual(created, ['earlier'])
  assert.deepEqual(result, { ok: true, value: { status: 'DONE' }, sessionID: 'earlier' })
})

test('run holds a hard slot while it continues an existing child session', async () => {
  const fake = createFakeApi()
  const { runner, semaphore } = createRunner(fake)
  const holder = await semaphore.acquire('other', 'other-call')
  assert.equal(holder, true)
  const pending = runner.run(specFor({ model: HARD_MODEL, resumeSessionID: 'earlier' }))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(fake.calls, [], 'A continued hard child must wait for a slot like a new one')
  semaphore.release()
  const result = await pending
  assert.equal(result.ok, true)
  assert.deepEqual(methodsOf(fake.calls), ['prompt', 'wait', 'context'])
})

test('run returns the object parsed from the last assistant message', async () => {
  const context = [reportMessage('```json\n{"status":"old"}\n```'), reportMessage('```json\n{"status":"DONE"}\n```'), { type: 'idle' }]
  const result = await createRunner(createFakeApi({ context })).runner.run(specFor())
  assert.deepEqual(result, { ok: true, value: { status: 'DONE' }, sessionID: CHILD_ID })
})

test('run returns invalid-report when no json block parses', async () => {
  const context = [reportMessage('no report here')]
  const result = await createRunner(createFakeApi({ context })).runner.run(specFor())
  assert.deepEqual(result, { ok: false, reason: 'invalid-report', sessionID: CHILD_ID })
})

test('run returns invalid-report when a required field is missing', async () => {
  const context = jsonReport({ other: 1 })
  const result = await createRunner(createFakeApi({ context })).runner.run(specFor())
  assert.equal(result.ok === false && result.reason, 'invalid-report')
})

for (const method of ['create', 'prompt', 'wait', 'context']) {
  test(`run returns session-error with the message when ${method} throws`, async () => {
    const fake = createFakeApi({ failures: { [method]: 'boom' } })
    const result = await createRunner(fake).runner.run(specFor())
    assert.equal(result.ok === false && result.reason, 'session-error: boom')
  })
}

test('run returns session-error when the model has no provider prefix', async () => {
  const result = await createRunner(createFakeApi()).runner.run(specFor({ model: 'routine' }))
  assert.equal(result.ok === false && result.reason, 'session-error: model must be provider/id, got routine')
})

test('run holds a semaphore slot while a hard model child runs', async () => {
  const fake = createFakeApi({ waitNeverResolves: true })
  const { runner, semaphore } = createRunner(fake, HARD_MODEL, 0.05)
  const holder = await semaphore.acquire('other', 'other-call')
  assert.equal(holder, true)
  let started = false
  const pending = runner.run(specFor({ model: HARD_MODEL })).then(() => undefined)
  await new Promise((resolve) => setTimeout(resolve, 20))
  started = fake.calls.length > 0
  semaphore.release()
  await pending
  assert.equal(started, false)
})

test('child timing isolates queued admission with liveness from session execution', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', (): number => now)
  const liveness = Promise.withResolvers<boolean>()
  const creation = Promise.withResolvers<{ id: string }>()
  const reportReady = Promise.withResolvers<void>()
  const fake = createFakeApi({ createReply: creation.promise, waitReply: reportReady.promise })
  const semaphore = createSlotSemaphore(1, (id): Promise<boolean> =>
    id === 'holder' ? Promise.resolve(true) : liveness.promise,
  )
  await semaphore.acquire('holder', 'holder-call')
  const runner = createChildSessionRunner({ api: fake.api, semaphore, hardModel: HARD_MODEL, timeoutSeconds: 5 })
  const spans: unknown[] = []
  const startTiming = (phase: string): ((outcome: string) => void) => {
    const start = performance.now()
    return (outcome): void => { spans.push({ phase, start, durationMs: performance.now() - start, outcome }) }
  }
  const running = runner.run({ ...specFor({ model: HARD_MODEL }), startTiming })

  now = 10
  semaphore.release()
  now = 25
  liveness.resolve(true)
  await immediateCheckpoint()
  assert.deepEqual(methodsOf(fake.calls), ['create'])
  now = 30
  creation.resolve({ id: CHILD_ID })
  await immediateCheckpoint()
  assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'wait'])
  now = 42
  reportReady.resolve()
  assert.equal((await running).ok, true)
  assert.deepEqual(spans, [
    { phase: 'hard-admission', start: 0, durationMs: 25, outcome: 'success' },
    { phase: 'child', start: 25, durationMs: 17, outcome: 'success' },
  ])
})

test('run returns cancelled without creating a child or releasing a slot when aborted while queued', async (context) => {
  const { api, calls } = createFakeApi()
  const semaphore = createSlotSemaphore(1, async () => true)
  const release = context.mock.method(semaphore, 'release')
  const runner = createChildSessionRunner({ api, semaphore, hardModel: HARD_MODEL, timeoutSeconds: 5 })
  const controller = new AbortController()
  await semaphore.acquire('holder', 'holder-call')

  const running = runner.run(specFor({ model: HARD_MODEL, signal: controller.signal }))
  controller.abort()
  const checkpoint = new Promise<undefined>((resolve) => setImmediate(resolve, undefined))
  const result = await Promise.race([running, checkpoint])

  assert.deepEqual(result, { ok: false, reason: 'cancelled' }, 'run must return cancelled before the holder releases')
  assert.deepEqual(calls, [])
  assert.equal(release.mock.callCount(), 0)
})

test('run returns cancelled before creating a child when abort follows a grant', async (context) => {
  const { api, calls } = createFakeApi()
  const slots = createSlotSemaphore(1, async () => true)
  const controller = new AbortController()
  const semaphore: SlotSemaphore = {
    ...slots,
    acquire(sessionID, callID, signal) {
      const grant = slots.acquire(sessionID, callID, signal)
      void grant.then((granted) => {
        if (granted) controller.abort()
      })
      return grant
    },
  }
  const release = context.mock.method(semaphore, 'release')
  const runner = createChildSessionRunner({ api, semaphore, hardModel: HARD_MODEL, timeoutSeconds: 5 })

  const result = await runner.run(specFor({ model: HARD_MODEL, signal: controller.signal }))

  assert.deepEqual(result, { ok: false, reason: 'cancelled' }, 'run must return cancelled after an aborted handoff')
  assert.deepEqual(calls, [])
  assert.equal(release.mock.callCount(), 1)
})

test('run does not acquire a slot for a routine model', async () => {
  const { runner, semaphore } = createRunner(createFakeApi())
  await semaphore.acquire('other', 'other-call')
  const result = await runner.run(specFor({ model: 'openai/routine' }))
  assert.equal(result.ok, true)
})

test('run returns no hard slot when acquire resolves false', async () => {
  const fake = createFakeApi()
  const semaphore = createSlotSemaphore(1, async () => false)
  const runner = createChildSessionRunner({ api: fake.api, semaphore, hardModel: HARD_MODEL, timeoutSeconds: 5 })
  const result = await runner.run(specFor({ model: HARD_MODEL }))
  assert.deepEqual(result, { ok: false, reason: 'session-error: no hard slot' })
})

test('run releases the slot after a recovery wait confirms idle', async (t): Promise<void> => {
  const fake = createFakeApi({ failures: { wait: 'boom' } })
  const firstWait = fake.api.session.wait
  const idle = Promise.withResolvers<void>()
  let isFirstWait = true
  t.mock.method(fake.api.session, 'wait', (input: { sessionID: string }): Promise<unknown> => {
    if (!isFirstWait) return idle.promise
    isFirstWait = false
    return firstWait(input)
  })
  const { runner, semaphore } = createRunner(fake)
  const running = runner.run(specFor({ model: HARD_MODEL }))
  const next = semaphore.acquire('next', 'next-call')
  await immediateCheckpoint()
  assert.equal(await Promise.race([next, immediateCheckpoint()]), undefined, 'failed wait must not release the slot')
  idle.resolve()

  assert.equal(await Promise.race([next, immediateCheckpoint()]), true, 'recovery idle proof must release the slot')
  assert.deepEqual(await running, { ok: false, reason: 'session-error: boom', sessionID: CHILD_ID })
  semaphore.release()
})

test('run starts hard cleanup when a wait rejection cannot be formatted', async (t): Promise<void> => {
  const fake = createFakeApi()
  let firstWait = true
  t.mock.method(fake.api.session, 'wait', async (): Promise<void> => {
    if (!firstWait) return
    firstWait = false
    throw Object.create(null)
  })

  const result = await createRunner(fake).runner.run(specFor({ model: HARD_MODEL }))

  assert.equal(methodsOf(fake.calls).includes('interrupt'), true, 'An unreadable wait rejection must still interrupt the hard child')
  assert.deepEqual(result, { ok: false, reason: 'session-error: Rejection has no readable message', sessionID: CHILD_ID })
})

test('run interrupts the child and returns child-timeout when wait exceeds the timeout', async () => {
  const fake = createFakeApi({ waitNeverResolves: true })
  const result = await createRunner(fake, HARD_MODEL, 0.05).runner.run(specFor())
  assert.deepEqual(result, { ok: false, reason: 'child-timeout', sessionID: CHILD_ID })
  assert.deepEqual(fake.calls.at(-1), { method: 'interrupt', args: { sessionID: CHILD_ID } })
})

test('run interrupts the child and returns cancelled when the signal fires', async () => {
  const fake = createFakeApi({ waitNeverResolves: true })
  const controller = new AbortController()
  const pending = createRunner(fake).runner.run(specFor({ signal: controller.signal }))
  await new Promise((resolve) => setTimeout(resolve, 10))
  controller.abort()
  const result = await pending
  assert.deepEqual(result, { ok: false, reason: 'cancelled', sessionID: CHILD_ID })
  assert.equal(methodsOf(fake.calls).at(-1), 'interrupt')
})

for (const trigger of ['timeout', 'cancelled'] as const) {
  test(`child timing retains the ${trigger} trigger when interrupt rejects`, { timeout: 2000 }, async (t): Promise<void> => {
    const controller = new AbortController()
    const promptReply = Promise.withResolvers<void>()
    const fake = createFakeApi(trigger === 'timeout' ? { waitNeverResolves: true } : { promptReply: promptReply.promise })
    const interruptStarted = Promise.withResolvers<{ sessionID: string }>()
    const interruptReply = Promise.withResolvers<void>()
    const interrupt = t.mock.method(fake.api.session, 'interrupt', (input: { sessionID: string }): Promise<void> => {
      interruptStarted.resolve(input)
      return interruptReply.promise
    })
    const { runner, semaphore } = createRunner(fake, HARD_MODEL, 0)
    const childOutcomes: string[] = []
    const running = runner.run(specFor({
      model: HARD_MODEL, signal: controller.signal,
      startTiming: (phase) => (outcome): void => {
        if (phase === 'child') childOutcomes.push(outcome)
      },
    }))
    if (trigger === 'cancelled') {
      await immediateCheckpoint()
      assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt'])
      controller.abort()
    }
    assert.deepEqual(await interruptStarted.promise, { sessionID: CHILD_ID })
    const nextSlot = semaphore.acquire('next', 'next-call')
    assert.equal(await Promise.race([nextSlot, immediateCheckpoint()]), undefined)
    assert.deepEqual(childOutcomes, [])

    interruptReply.reject(new Error('interrupt connection lost'))
    const result = await running

    assert.equal(await Promise.race([nextSlot, immediateCheckpoint()]), undefined, 'interrupt failure is not idle proof')
    assert.deepEqual(result, { ok: false, reason: trigger === 'timeout' ? 'child-timeout' : 'cancelled', sessionID: CHILD_ID })
    assert.equal(interrupt.mock.callCount(), 1)
    assert.deepEqual(childOutcomes, [trigger])
  })
}

test('run reports an unreadable interrupt rejection before the hard cleanup deadline', { timeout: 2000 }, async (t): Promise<void> => {
  t.mock.method(performance, 'now', (): number => 0)
  const idle = Promise.withResolvers<void>()
  const fake = createFakeApi({ waitReply: idle.promise })
  const interrupt = Promise.withResolvers<void>()
  const interrupting = Promise.withResolvers<void>()
  t.mock.method(fake.api.session, 'interrupt', (): Promise<void> => {
    interrupting.resolve()
    return interrupt.promise
  })
  const user = new AbortController()
  const observations: ChildObservation[] = []
  const running = createRunner(fake).runner.run(specFor({
    model: HARD_MODEL, signal: user.signal,
    onObservation: (observation): void => { observations.push(observation) },
  }))
  try {
    await immediateCheckpoint()
    user.abort()
    await interrupting.promise
    interrupt.reject(Object.create(null))
    const checkpoint = new Promise<undefined>((resolve) => process.nextTick(resolve, undefined))

    assert.deepEqual(await Promise.race([running, checkpoint]), {
      ok: false, reason: 'cancelled', sessionID: CHILD_ID,
    }, 'An unreadable interrupt rejection must settle cleanup without waiting for its deadline')
    assert.deepEqual(observations.find(({ kind }) => kind === 'cleanup-unconfirmed'), {
      kind: 'cleanup-unconfirmed', sessionID: CHILD_ID, trigger: 'cancelled', atMs: 0,
      interruptError: 'Rejection has no readable message',
    })
  } finally {
    idle.resolve()
    await running
  }
})

test('hard cleanup uses recorded idle when its deadline timer runs before the idle continuation', async (t): Promise<void> => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  t.mock.method(performance, 'now', (): number => now)
  const idle = Promise.withResolvers<void>()
  const fake = createFakeApi({ waitReply: idle.promise })
  const user = new AbortController()
  const observations: ChildObservation[] = []
  const running = createRunner(fake).runner.run(specFor({
    model: HARD_MODEL, signal: user.signal,
    onObservation: (observation): void => {
      observations.push(observation)
      if (observation.kind !== 'idle') return
      now = 1000
      t.mock.timers.tick(1000)
    },
  }))
  await immediateCheckpoint()
  user.abort()
  await immediateCheckpoint()
  assert.equal(observations.some(({ kind }) => kind === 'cleanup-started'), true)

  now = 999
  idle.resolve()
  await running

  assert.deepEqual(observations.find(({ kind }) => kind === 'cleanup-confirmed' || kind === 'cleanup-unconfirmed'), {
    kind: 'cleanup-confirmed', sessionID: CHILD_ID, trigger: 'cancelled', atMs: 999,
  }, 'The deadline timer must honour idle proof recorded before the deadline')
})

test('confirmed hard cleanup settles when the standalone child timing callback throws', async (t): Promise<void> => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', (): number => 0)
  const idle = Promise.withResolvers<void>()
  const fake = createFakeApi({ waitReply: idle.promise })
  const { runner, semaphore } = createRunner(fake)
  const user = new AbortController()
  const timingAttempts: string[] = []
  const startTiming: NonNullable<ChildRunSpec['startTiming']> = (phase) => (outcome): void => {
    if (phase !== 'child') return
    timingAttempts.push(outcome)
    throw new Error('Cannot record child timing')
  }
  const running = runner.run(specFor({ model: HARD_MODEL, signal: user.signal, startTiming }))
  const next = semaphore.acquire('next', 'next-call')
  await immediateCheckpoint()
  user.abort()
  await immediateCheckpoint()
  assert.equal(methodsOf(fake.calls).at(-1), 'interrupt')
  idle.resolve()

  assert.deepEqual(await Promise.race([running, immediateCheckpoint()]),
    { ok: false, reason: 'cancelled', sessionID: CHILD_ID }, 'A timing callback failure must not leave cleanup pending')
  assert.deepEqual(timingAttempts, ['cancelled'])
  assert.equal(await Promise.race([next, immediateCheckpoint()]), true)
  semaphore.release()
})

for (const reply of ['acknowledged', 'pending'] as const) {
  test(`an ${reply === 'pending' ? 'unanswered' : reply} interrupt cannot return the slot before post-acceptance idle`, async (t): Promise<void> => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0
    t.mock.method(performance, 'now', (): number => now)
    const acceptance = Promise.withResolvers<void>()
    const idle = Promise.withResolvers<void>()
    const interrupt = Promise.withResolvers<void>()
    const fake = createFakeApi({ promptReply: acceptance.promise, waitReply: idle.promise })
    if (reply === 'pending') t.mock.method(fake.api.session, 'interrupt', (): Promise<void> => interrupt.promise)
    const user = new AbortController()
    const { runner, semaphore } = createRunner(fake)
    const running = runner.run(specFor({ model: HARD_MODEL, signal: user.signal }))
    const next = semaphore.acquire('next', 'next-call')
    const third = semaphore.acquire('third', 'third-call')
    await immediateCheckpoint()
    user.abort()
    assert.equal(await Promise.race([running, immediateCheckpoint()]), undefined)
    assert.equal(await Promise.race([next, immediateCheckpoint()]), undefined)
    assert.equal(methodsOf(fake.calls).includes('wait'), false)

    now = 1001
    t.mock.timers.tick(1001)
    const result = await Promise.race([running, immediateCheckpoint()])
    assert.deepEqual(result, { ok: false, reason: 'cancelled', sessionID: CHILD_ID })
    acceptance.resolve()
    await immediateCheckpoint()
    assert.equal(await Promise.race([next, immediateCheckpoint()]), undefined, 'prompt acceptance is not idle proof')
    idle.resolve()

    assert.equal(await Promise.race([next, immediateCheckpoint()]), true)
    assert.equal(await Promise.race([third, immediateCheckpoint()]), undefined, 'late idle must release exactly one slot')
    assert.deepEqual(await running, result, 'late idle cannot change the returned result')
    assert.deepEqual(methodsOf(fake.calls).filter((method) => method === 'wait' || method === 'context'), ['wait'])
    interrupt.resolve()
    semaphore.release()
    assert.equal(await third, true)
    semaphore.release()
  })
}

test('a rejected custody-only wait does not retry after late prompt acceptance', async (t): Promise<void> => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const acceptance = Promise.withResolvers<void>()
  const idle = Promise.withResolvers<void>()
  const fake = createFakeApi({ promptReply: acceptance.promise, waitReply: idle.promise })
  const admission = new AbortController()
  const { runner, semaphore } = createRunner(fake)
  let observing = true
  const running = runner.run(specFor({
    model: HARD_MODEL, admissionSignal: admission.signal, isObserving: (): boolean => observing,
  }))
  const next = semaphore.acquire('next', 'next-call')
  await immediateCheckpoint()
  admission.abort()
  observing = false
  acceptance.resolve()
  await immediateCheckpoint()
  idle.reject(new Error('late wait lost its response'))
  await immediateCheckpoint()
  t.mock.timers.tick(6000)

  assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'wait'], 'Custody-only rejection must not interrupt or repeat the wait')
  assert.equal(await Promise.race([next, immediateCheckpoint()]), undefined, 'A rejected custody wait is not idle proof')
  assert.deepEqual(await Promise.race([running, immediateCheckpoint()]), { ok: false, reason: 'admission-closed', sessionID: CHILD_ID })
})

test('late positive custody proof returns exactly one lease without arming a timer', async (t): Promise<void> => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const timer = t.mock.method(globalThis, 'setTimeout')
  const acceptance = Promise.withResolvers<void>()
  const idle = Promise.withResolvers<void>()
  const fake = createFakeApi({ promptReply: acceptance.promise, waitReply: idle.promise })
  const admission = new AbortController()
  const { runner, semaphore } = createRunner(fake)
  const records: ChildTerminal[] = []
  const running = runner.run(specFor({
    model: HARD_MODEL, admissionSignal: admission.signal, isObserving: (): boolean => !admission.signal.aborted,
    onTerminal: (record): void => { records.push(record) },
  }))
  const next = semaphore.acquire('next', 'next-call')
  const third = semaphore.acquire('third', 'third-call')
  await immediateCheckpoint()
  admission.abort()
  acceptance.resolve()
  await immediateCheckpoint()

  const result = await running
  assert.deepEqual(result, { ok: false, reason: 'admission-closed', sessionID: CHILD_ID })
  assert.equal(timer.mock.callCount(), 0, 'A custody-only wait must not arm a normal timer')
  assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'wait'])
  assert.equal(await Promise.race([next, immediateCheckpoint()]), undefined, 'Prompt acceptance is not idle proof')
  const [terminal] = records
  idle.resolve()

  assert.equal(await Promise.race([next, immediateCheckpoint()]), true)
  assert.equal(await Promise.race([third, immediateCheckpoint()]), undefined, 'Proof must release exactly one lease')
  assert.deepEqual(records, [terminal], 'Late proof cannot publish another terminal record')
  assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'wait'])
  semaphore.release()
  assert.equal(await third, true)
  semaphore.release()
})

for (const sessionID of [CHILD_ID, 'different-child'] as const) {
  test(`a custody-only wait treats absence of ${sessionID} as ${sessionID === CHILD_ID ? 'lease proof' : 'unrelated'}`, async (): Promise<void> => {
    const acceptance = Promise.withResolvers<void>()
    const wait = Promise.withResolvers<void>()
    const fake = createFakeApi({ promptReply: acceptance.promise, waitReply: wait.promise })
    const { runner, semaphore } = createRunner(fake)
    const admission = new AbortController()
    const records: ChildTerminal[] = []
    const running = runner.run(specFor({
      model: HARD_MODEL, admissionSignal: admission.signal, isObserving: (): boolean => !admission.signal.aborted,
      onTerminal: (record): void => { records.push(record) },
    }))
    const next = semaphore.acquire('next', 'next-call')
    const third = semaphore.acquire('third', 'third-call')
    await immediateCheckpoint()
    admission.abort()
    acceptance.resolve()
    const result = await running
    const [terminal] = records
    wait.reject(Object.assign(new Error('Session not found'), { _tag: 'Session.NotFoundError', sessionID }))

    const provesAbsence = sessionID === CHILD_ID
    assert.equal(await Promise.race([next, immediateCheckpoint()]), provesAbsence ? true : undefined,
      'Only exact-session absence can return the held lease')
    assert.equal(await Promise.race([third, immediateCheckpoint()]), undefined)
    assert.deepEqual(await running, result)
    assert.deepEqual(records, [terminal])
    assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'wait'])
    if (provesAbsence) {
      semaphore.release()
      assert.equal(await third, true)
      semaphore.release()
    }
  })
}

for (const operation of ['prompt', 'wait'] as const) {
  test(`exact session absence from an active hard ${operation} does not start cleanup`, async (t): Promise<void> => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const fake = createFakeApi()
    const error = Object.assign(new Error('Session not found'), { _tag: 'Session.NotFoundError', sessionID: CHILD_ID })
    const call = t.mock.method(fake.api.session, operation, async (): Promise<never> => { throw error })
    const { runner, semaphore } = createRunner(fake)
    const running = runner.run(specFor({ model: HARD_MODEL }))
    const next = semaphore.acquire('next', 'next-call')

    assert.deepEqual(await Promise.race([running, immediateCheckpoint()]),
      { ok: false, reason: 'session-error: Session not found', sessionID: CHILD_ID },
      'Exact absence must preserve the phase failure without waiting for cleanup')
    assert.equal(call.mock.callCount(), 1)
    assert.equal(methodsOf(fake.calls).includes('interrupt'), false)
    assert.equal(methodsOf(fake.calls).includes('context'), false)
    assert.equal(await Promise.race([next, immediateCheckpoint()]), true)
    semaphore.release()
  })
}

test('an untyped prompt rejection naming the hard child keeps its slot after interrupt acknowledgement', async (t): Promise<void> => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  t.mock.method(performance, 'now', (): number => now)
  const prompt = Promise.withResolvers<void>()
  const fake = createFakeApi({ promptReply: prompt.promise })
  const { runner, semaphore } = createRunner(fake)
  const competitor = new AbortController()
  const running = runner.run(specFor({ model: HARD_MODEL }))
  const next = semaphore.acquire('next', 'next-call', competitor.signal)
  try {
    await immediateCheckpoint()
    prompt.reject(Object.assign(new Error('Session not found'), { sessionID: CHILD_ID }))
    await immediateCheckpoint()
    assert.deepEqual(fake.calls.at(-1), { method: 'interrupt', args: { sessionID: CHILD_ID } })
    now = 1000
    t.mock.timers.tick(1000)

    assert.deepEqual(await running, { ok: false, reason: 'session-error: Session not found', sessionID: CHILD_ID })
    assert.equal(await Promise.race([next, immediateCheckpoint()]), undefined, 'An untyped rejection and interrupt acknowledgement are not idle proof')
  } finally {
    competitor.abort()
    if (await next) semaphore.release()
  }
})

test('a hard wait absence wins over cancellation re-entering its idle observer', async (t): Promise<void> => {
  let now = 0
  t.mock.method(performance, 'now', (): number => now)
  const wait = Promise.withResolvers<void>()
  const fake = createFakeApi({ waitReply: wait.promise })
  const { runner } = createRunner(fake)
  const user = new AbortController()
  const records: ChildTerminal[] = []
  const running = runner.run(specFor({
    model: HARD_MODEL, signal: user.signal,
    onObservation: ({ kind }): void => {
      if (kind !== 'idle') return
      now = 1000
      user.abort()
    },
    onTerminal: (record): void => { records.push(record) },
  }))
  await immediateCheckpoint()
  now = 999
  wait.reject(Object.assign(new Error('Session not found'), { _tag: 'Session.NotFoundError', sessionID: CHILD_ID }))

  const failure = { ok: false, reason: 'session-error: Session not found', sessionID: CHILD_ID }
  assert.deepEqual(await running, failure, 'Cancellation re-entering the idle observer must not displace exact absence')
  assert.deepEqual(records, [{ status: 'fulfilled', value: failure, outcome: 'failure', atMs: 999 }])
  assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'wait'])
})

test('cancelled hard cleanup does not retry a wait that proves exact session absence', async (t): Promise<void> => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', (): number => 0)
  const wait = Promise.withResolvers<void>()
  const fake = createFakeApi({ waitReply: wait.promise })
  const { runner, semaphore } = createRunner(fake)
  const user = new AbortController()
  const running = runner.run(specFor({ model: HARD_MODEL, signal: user.signal }))
  const next = semaphore.acquire('next', 'next-call')
  await immediateCheckpoint()
  user.abort()
  await immediateCheckpoint()
  assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'wait', 'interrupt'])
  wait.reject(Object.assign(new Error('Session not found'), { _tag: 'Session.NotFoundError', sessionID: CHILD_ID }))

  assert.deepEqual(await Promise.race([running, immediateCheckpoint()]), { ok: false, reason: 'cancelled', sessionID: CHILD_ID })
  assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'wait', 'interrupt'], 'Exact absence must satisfy the recovery wait')
  assert.equal(await Promise.race([next, immediateCheckpoint()]), true)
  semaphore.release()
})

test('an already-armed hard timeout keeps its original deadline after the cutoff', async (t): Promise<void> => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  t.mock.method(performance, 'now', (): number => now)
  const idle = Promise.withResolvers<void>()
  const fake = createFakeApi({ waitReply: idle.promise })
  const admission = new AbortController()
  const { runner } = createRunner(fake, HARD_MODEL, 2)
  let observing = true
  const running = runner.run(specFor({
    model: HARD_MODEL, admissionSignal: admission.signal, isObserving: (): boolean => observing,
  }))
  await immediateCheckpoint()
  now = 999
  t.mock.timers.tick(999)
  admission.abort()
  now = 1999
  observing = false
  t.mock.timers.tick(1000)
  await immediateCheckpoint()
  assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'wait'], 'Cutoff alone cannot interrupt accepted work')

  now = 2000
  t.mock.timers.tick(1)
  await immediateCheckpoint()
  assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'wait', 'interrupt'], 'The original timeout must still interrupt')
  idle.resolve()
  assert.deepEqual(await running, { ok: false, reason: 'child-timeout', sessionID: CHILD_ID })
})

test('reports the created child session ID before prompting it', async () => {
  const fake = createFakeApi()
  await createRunner(fake).runner.run(
    specFor({
      onSessionCreated: (sessionID) => {
        fake.calls.push({ method: 'reported', args: sessionID })
      },
    }),
  )
  assert.deepEqual(methodsOf(fake.calls).slice(0, 3), ['create', 'reported', 'prompt'])
  assert.equal(fake.calls[1].args, CHILD_ID)
})

test('run returns cancelled without creating a child when the signal is already aborted', async () => {
  const fake = createFakeApi()
  const result = await createRunner(fake).runner.run(specFor({ signal: AbortSignal.abort() }))
  assert.deepEqual(result, { ok: false, reason: 'cancelled' })
  assert.deepEqual(fake.calls, [])
})

function immediateCheckpoint(): Promise<undefined> {
  return new Promise((resolve) => setImmediate(resolve, undefined))
}

test('closed admission prevents a routine child from being created', async (): Promise<void> => {
  const fake = createFakeApi()
  const { runner } = createRunner(fake)
  const spec = specFor({ admissionSignal: AbortSignal.abort() })

  const result = await runner.run(spec)

  assert.deepEqual(methodsOf(fake.calls), [], 'closed admission must prevent session creation')
  assert.deepEqual(result, { ok: false, reason: 'admission-closed' })
})

test('closed admission takes precedence over a malformed non-hard model', async (): Promise<void> => {
  const { runner } = createRunner(createFakeApi())
  const spec = specFor({ model: 'routine', admissionSignal: AbortSignal.abort() })

  const result = await runner.run(spec)

  assert.deepEqual(result, { ok: false, reason: 'admission-closed' }, 'closed admission must take precedence over model validation')
})

test('closing admission rejects a queued hard child while its active peer finishes', async (context): Promise<void> => {
  const waitFinished = Promise.withResolvers<void>()
  const fake = createFakeApi({ waitReply: waitFinished.promise })
  const { runner, semaphore } = createRunner(fake)
  const release = context.mock.method(semaphore, 'release')
  const admission = new AbortController()
  const spec = specFor({ model: HARD_MODEL, admissionSignal: admission.signal })
  const active = runner.run(spec)
  let queued: ReturnType<typeof runner.run> | undefined

  try {
    await immediateCheckpoint()
    assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'wait'])
    queued = runner.run({ ...spec, slotKey: 'queued-call' })
    admission.abort()

    const result = await Promise.race([queued, immediateCheckpoint()])
    assert.deepEqual(result, { ok: false, reason: 'admission-closed' }, 'queued child must return before the active peer finishes')
    assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'wait'])
    assert.equal(release.mock.callCount(), 0)
    assert.equal(await Promise.race([active, immediateCheckpoint()]), undefined, 'admission closure must not end the active run')
    waitFinished.resolve()
    assert.equal((await active).ok, true)
    assert.equal(release.mock.callCount(), 1)
  } finally {
    waitFinished.resolve()
    await active
    await queued
  }
})

test('closing admission frees a pending hard reservation with a user signal present', async (context): Promise<void> => {
  const { api, calls } = createFakeApi()
  const admission = new AbortController()
  const user = new AbortController()
  const spec = specFor({ model: HARD_MODEL, admissionSignal: admission.signal, signal: user.signal })
  const liveness = Promise.withResolvers<boolean>()
  const semaphore = createSlotSemaphore(1, (sessionID): Promise<boolean> =>
    sessionID === spec.parentID ? liveness.promise : Promise.resolve(true),
  )
  const release = context.mock.method(semaphore, 'release')
  const runner = createChildSessionRunner({ api, semaphore, hardModel: HARD_MODEL, timeoutSeconds: 5 })
  const running = runner.run(spec)
  const competitorController = new AbortController()
  const competitor = semaphore.acquire('competitor', 'competitor-call', competitorController.signal)

  try {
    assert.equal(await Promise.race([competitor, immediateCheckpoint()]), undefined, 'reservation must occupy the slot')
    admission.abort()

    const result = await Promise.race([running, immediateCheckpoint()])
    assert.deepEqual(result, { ok: false, reason: 'admission-closed' }, 'reserved child must return before liveness resolves')
    assert.equal(await Promise.race([competitor, immediateCheckpoint()]), true, 'the reservation must be returned to the semaphore')
    assert.deepEqual(calls, [])
    assert.equal(release.mock.callCount(), 0)
  } finally {
    competitorController.abort()
    liveness.resolve(true)
    await running
    if (await competitor) semaphore.release()
  }
})

test('closing admission just after a grant skips child setup', async (context): Promise<void> => {
  const { api, calls } = createFakeApi()
  const admission = new AbortController()
  const slots = createSlotSemaphore(1, async (): Promise<boolean> => true)
  const semaphore: SlotSemaphore = {
    ...slots,
    acquire(sessionID, callID, signal): Promise<boolean> {
      const grant = slots.acquire(sessionID, callID, signal)
      void grant.then((granted): void => {
        if (granted) admission.abort()
      })
      return grant
    },
  }
  const release = context.mock.method(semaphore, 'release')
  const runner = createChildSessionRunner({ api, semaphore, hardModel: HARD_MODEL, timeoutSeconds: 5 })
  const spec: ChildRunSpec = {
    ...specFor({ admissionSignal: admission.signal }),
    get model(): string {
      return admission.signal.aborted ? 'unavailable' : HARD_MODEL
    },
  }

  const result = await runner.run(spec)

  assert.deepEqual(result, { ok: false, reason: 'admission-closed' }, 'closed admission must take precedence over child setup after a grant')
  assert.deepEqual(calls, [])
  assert.equal(release.mock.callCount(), 1, 'a granted slot must be released exactly once')
})

test('closing admission while building the create request prevents session creation', async (context): Promise<void> => {
  const fake = createFakeApi()
  const { runner, semaphore } = createRunner(fake)
  const release = context.mock.method(semaphore, 'release')
  const admission = new AbortController()
  const spec: ChildRunSpec = {
    ...specFor({ model: HARD_MODEL, admissionSignal: admission.signal }),
    get agent(): string {
      admission.abort()
      return 'build'
    },
  }

  const result = await runner.run(spec)

  assert.deepEqual(fake.calls, [], 'admission closing during request setup must prevent the create call')
  assert.deepEqual(result, { ok: false, reason: 'admission-closed' })
  assert.equal(release.mock.callCount(), 1, 'a granted slot must be released exactly once')
})

test('closing admission during hard creation prevents the prompt', async (): Promise<void> => {
  const creation = Promise.withResolvers<{ id: string }>()
  const fake = createFakeApi({ createReply: creation.promise })
  const { runner, semaphore } = createRunner(fake)
  const admission = new AbortController()
  const running = runner.run(specFor({ model: HARD_MODEL, admissionSignal: admission.signal }))
  await immediateCheckpoint()
  assert.deepEqual(methodsOf(fake.calls), ['create'])

  admission.abort()
  creation.resolve({ id: CHILD_ID })

  assert.deepEqual(await running, { ok: false, reason: 'admission-closed', sessionID: CHILD_ID })
  assert.deepEqual(methodsOf(fake.calls), ['create'])
  assert.equal(await Promise.race([semaphore.acquire('next', 'next-call'), immediateCheckpoint()]), true)
})

test('closing admission during prompt setup prevents sending work after the slot returns', async (): Promise<void> => {
  const fake = createFakeApi()
  const { runner, semaphore } = createRunner(fake)
  const admission = new AbortController()
  const spec: ChildRunSpec = {
    ...specFor({ model: HARD_MODEL, admissionSignal: admission.signal }),
    get text(): string {
      admission.abort()
      return 'do not send after closure'
    },
  }

  assert.deepEqual(await runner.run(spec), { ok: false, reason: 'admission-closed', sessionID: CHILD_ID })
  assert.deepEqual(methodsOf(fake.calls), ['create'])
  assert.equal(await Promise.race([semaphore.acquire('next', 'next-call'), immediateCheckpoint()]), true)
})

for (const phase of ['creation', 'reporting'] as const) {
  test(`closed admission returns a safe hard slot despite pending ${phase}`, async (t): Promise<void> => {
    const admission = new AbortController()
    const fake = createFakeApi()
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    if (phase === 'creation') {
      t.mock.method(fake.api.session, 'create', async (): Promise<{ id: string }> => {
        entered.resolve()
        await finish.promise
        return { id: CHILD_ID }
      })
    } else {
      t.mock.method(fake.api.session, 'context', async (): Promise<readonly ContextMessage[]> => {
        entered.resolve()
        await finish.promise
        return jsonReport({ status: 'DONE' })
      })
    }
    const { runner, semaphore } = createRunner(fake)
    const running = runner.run(specFor({ model: HARD_MODEL, admissionSignal: admission.signal }))
    const next = semaphore.acquire('next', 'next-call')
    try {
      await entered.promise
      admission.abort()
      assert.equal(await Promise.race([next, immediateCheckpoint()]), true, 'a safe slot must return while the RPC is pending')
      assert.equal(await Promise.race([running, immediateCheckpoint()]), undefined)
      const third = semaphore.acquire('third', 'third-call')
      finish.resolve()
      await running
      assert.equal(await Promise.race([third, immediateCheckpoint()]), undefined, 'late completion must not release twice')
      semaphore.release()
      assert.equal(await third, true)
    } finally {
      finish.resolve()
      await running
      semaphore.release()
    }
  })
}

test('user cancellation during creation interrupts the child without prompting it', async (): Promise<void> => {
  const creation = Promise.withResolvers<{ id: string }>()
  const fake = createFakeApi({ createReply: creation.promise })
  const user = new AbortController()
  const { runner } = createRunner(fake)
  const running = runner.run(specFor({ signal: user.signal }))
  assert.deepEqual(methodsOf(fake.calls), ['create'])

  user.abort()
  creation.resolve({ id: CHILD_ID })

  const result = await running
  assert.deepEqual(methodsOf(fake.calls), ['create', 'interrupt'], 'the child returned after cancellation must only be interrupted')
  assert.deepEqual(fake.calls.at(-1)?.args, { sessionID: CHILD_ID })
  assert.deepEqual(result, { ok: false, reason: 'cancelled', sessionID: CHILD_ID })
})

test('user cancellation during creation interrupts the child even if its callback throws', async (): Promise<void> => {
  const creation = Promise.withResolvers<{ id: string }>()
  const fake = createFakeApi({ createReply: creation.promise })
  const user = new AbortController()
  const { runner } = createRunner(fake)
  const running = runner.run(specFor({
    signal: user.signal,
    onSessionCreated: (sessionID): never => {
      fake.calls.push({ method: 'reported', args: sessionID })
      throw new Error('child notification failed')
    },
  }))
  assert.deepEqual(methodsOf(fake.calls), ['create'])

  user.abort()
  creation.resolve({ id: CHILD_ID })

  const result = await running
  assert.deepEqual(fake.calls.slice(1), [
    { method: 'reported', args: CHILD_ID },
    { method: 'interrupt', args: { sessionID: CHILD_ID } },
  ], 'a failed notification must not prevent the cancelled child from being interrupted once')
  assert.deepEqual(result, { ok: false, reason: 'cancelled', sessionID: CHILD_ID })
})

test('user cancellation interrupts a child while its prompt is pending', async (): Promise<void> => {
  const promptFinished = Promise.withResolvers<void>()
  const fake = createFakeApi({ promptReply: promptFinished.promise })
  const user = new AbortController()
  const { runner } = createRunner(fake)
  const running = runner.run(specFor({ signal: user.signal }))

  try {
    await immediateCheckpoint()
    assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt'])
    user.abort()

    const result = await Promise.race([running, immediateCheckpoint()])
    assert.deepEqual(result, { ok: false, reason: 'cancelled', sessionID: CHILD_ID }, 'run must interrupt without waiting for the prompt response')
  } finally {
    promptFinished.resolve()
    await running
  }

  await immediateCheckpoint()
  assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'interrupt'])
  assert.deepEqual(fake.calls.at(-1)?.args, { sessionID: CHILD_ID })
})

test('user cancellation at prompt completion prevents the wait call', async (): Promise<void> => {
  const promptFinished = Promise.withResolvers<void>()
  const fake = createFakeApi({ promptReply: promptFinished.promise })
  const user = new AbortController()
  const { runner } = createRunner(fake)
  const running = runner.run(specFor({ signal: user.signal }))
  await immediateCheckpoint()
  assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt'])

  promptFinished.resolve()
  queueMicrotask((): void => user.abort())

  const result = await running
  assert.deepEqual(methodsOf(fake.calls), ['create', 'prompt', 'interrupt'], 'cancellation must prevent wait even after the prompt settles')
  assert.deepEqual(result, { ok: false, reason: 'cancelled', sessionID: CHILD_ID })
})

test('a successful hard run holds its slot until its child finishes', async (context) => {
  const fake = createFakeApi()
  let enterWait: () => void = () => {}
  let finishWait: () => void = () => {}
  let enterReport: () => void = () => {}
  let finishReport: () => void = () => {}
  const waitEntered = new Promise<void>((resolve) => { enterWait = resolve })
  const waitFinished = new Promise<void>((resolve) => { finishWait = resolve })
  const reportEntered = new Promise<void>((resolve) => { enterReport = resolve })
  const reportFinished = new Promise<void>((resolve) => { finishReport = resolve })
  const api: ChildSessionApi = {
    session: {
      ...fake.api.session,
      wait: () => { enterWait(); return waitFinished },
      context: async () => { enterReport(); await reportFinished; return jsonReport({ status: 'DONE' }) },
    },
  }
  const semaphore = createSlotSemaphore(1, async () => true)
  const release = context.mock.method(semaphore, 'release')
  const runner = createChildSessionRunner({ api, semaphore, hardModel: HARD_MODEL, timeoutSeconds: 5 })
  const controller = new AbortController()
  const running = runner.run(specFor({ model: HARD_MODEL }))
  let competitor: Promise<boolean> | undefined

  try {
    assert.equal(await Promise.race([waitEntered.then(() => true), immediateCheckpoint()]), true, 'child must enter wait')
    competitor = semaphore.acquire('competitor', 'competitor-call', controller.signal)
    assert.equal(await Promise.race([competitor, immediateCheckpoint()]), undefined, 'competitor must wait while the child runs')
    finishWait()
    assert.equal(await Promise.race([reportEntered.then(() => true), immediateCheckpoint()]), true, 'child must enter report read')
    assert.equal(await Promise.race([competitor, immediateCheckpoint()]), undefined, 'competitor must wait while the report is read')
    finishReport()
    assert.deepEqual(await Promise.race([running, immediateCheckpoint()]), { ok: true, value: { status: 'DONE' }, sessionID: CHILD_ID })
    assert.equal(release.mock.callCount(), 1, 'runner must release exactly once')
    assert.equal(await Promise.race([competitor, immediateCheckpoint()]), true, 'competitor must acquire after successful completion')
  } finally {
    finishWait()
    finishReport()
    controller.abort()
    await running
    if (await competitor) semaphore.release()
  }
})

test('a denied hard run creates no child and releases no slot', async (context) => {
  const fake = createFakeApi()
  const semaphore = createSlotSemaphore(1, async () => false)
  const release = context.mock.method(semaphore, 'release')
  const runner = createChildSessionRunner({ api: fake.api, semaphore, hardModel: HARD_MODEL, timeoutSeconds: 5 })

  const result = await runner.run(specFor({ model: HARD_MODEL }))

  assert.deepEqual(result, { ok: false, reason: 'session-error: no hard slot' })
  assert.deepEqual(fake.calls, [])
  assert.equal(release.mock.callCount(), 0)
})

test('a routine run leaves another caller holding its slot', async () => {
  const fake = createFakeApi()
  const { runner, semaphore } = createRunner(fake)
  const competitorController = new AbortController()
  const runnerController = new AbortController()
  assert.equal(await semaphore.acquire('holder', 'holder-call'), true)
  const competitor = semaphore.acquire('competitor', 'competitor-call', competitorController.signal)
  const running = runner.run(specFor({ signal: runnerController.signal }))
  let holderReleased = false

  try {
    assert.deepEqual(await Promise.race([running, immediateCheckpoint()]), { ok: true, value: { status: 'DONE' }, sessionID: CHILD_ID }, 'routine run must finish without waiting for a slot')
    assert.equal(await Promise.race([competitor, immediateCheckpoint()]), undefined, 'competitor must wait for the owner')
    semaphore.release()
    holderReleased = true
    assert.equal(await Promise.race([competitor, immediateCheckpoint()]), true, 'competitor must acquire after the owner releases')
  } finally {
    competitorController.abort()
    runnerController.abort()
    if (!holderReleased) semaphore.release()
    assert.notEqual(await Promise.race([running, immediateCheckpoint()]), undefined, 'routine run must settle during cleanup')
    if (await competitor) semaphore.release()
  }
})

test('a pre-aborted hard run skips slot acquisition and child creation', async (context) => {
  const fake = createFakeApi()
  const semaphore = createSlotSemaphore(1, async () => true)
  const acquire = context.mock.method(semaphore, 'acquire')
  const runner = createChildSessionRunner({ api: fake.api, semaphore, hardModel: HARD_MODEL, timeoutSeconds: 5 })

  const result = await runner.run(specFor({ model: HARD_MODEL, signal: AbortSignal.abort() }))

  assert.deepEqual(result, { ok: false, reason: 'cancelled' })
  assert.deepEqual(fake.calls, [])
  assert.equal(acquire.mock.callCount(), 0)
})

test('a pre-aborted hard run leaves another caller holding its slot', async (context) => {
  const fake = createFakeApi()
  const semaphore = createSlotSemaphore(1, async () => true)
  const release = context.mock.method(semaphore, 'release')
  const runner = createChildSessionRunner({ api: fake.api, semaphore, hardModel: HARD_MODEL, timeoutSeconds: 5 })
  const competitorController = new AbortController()
  assert.equal(await semaphore.acquire('holder', 'holder-call'), true)
  const competitor = semaphore.acquire('competitor', 'competitor-call', competitorController.signal)
  let holderReleased = false

  try {
    assert.equal(await Promise.race([competitor, immediateCheckpoint()]), undefined, 'competitor must initially wait for the holder')
    const running = runner.run(specFor({ model: HARD_MODEL, signal: AbortSignal.abort() }))
    assert.deepEqual(await Promise.race([running, immediateCheckpoint()]), { ok: false, reason: 'cancelled' })
    assert.deepEqual(fake.calls, [])
    assert.equal(release.mock.callCount(), 0, 'pre-aborted run must not release the holder slot')
    assert.equal(await Promise.race([competitor, immediateCheckpoint()]), undefined, 'competitor must still wait for the holder')
    semaphore.release()
    holderReleased = true
    assert.equal(await Promise.race([competitor, immediateCheckpoint()]), true, 'competitor must acquire after the holder releases')
  } finally {
    competitorController.abort()
    if (!holderReleased) semaphore.release()
    if (await Promise.race([competitor, immediateCheckpoint()])) semaphore.release()
  }
})
