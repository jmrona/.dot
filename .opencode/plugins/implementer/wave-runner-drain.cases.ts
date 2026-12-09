import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { mkdirSync, realpathSync, type Stats } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { createSlotSemaphore } from '../rate-guard/semaphore.ts'
import { createChildSessionRunner, type ChildSessionApi, type ChildRunResult, type ChildRunSpec, type ChildTerminal } from './child-session.ts'
import type { ChecksInput, GateCommandResult, GateInput, GateResult } from './gate.ts'
import type { ProgressRecorder, WaveProgress } from './progress.ts'
import type { WavePlan } from './wave-plan.ts'
import { runWave, type WaveRunnerDependencies } from './wave-runner.ts'

interface ProgressFixtures {
  readonly buildPlan: (taskIds?: readonly string[]) => Extract<WavePlan, { kind: 'wave' }>
  readonly childFailure: (reason: string) => ChildRunResult
  readonly dependenciesFor: (script: readonly ChildRunResult[], gateResult?: GateResult, signal?: AbortSignal) => {
    readonly dependencies: WaveRunnerDependencies
    readonly runner: { readonly specs: readonly ChildRunSpec[] }
    readonly gate: { readonly inputs: readonly GateInput[] }
  }
  readonly progressRecorder: () => {
    readonly recorder: ProgressRecorder
    readonly state: () => WaveProgress
    readonly removals: () => number
  }
  readonly DONE: Extract<ChildRunResult, { ok: true }>
  readonly PASS: Extract<ChildRunResult, { ok: true }>
  readonly PASSING_GATE: GateResult
}

interface CheckFixtures extends Omit<ProgressFixtures, 'PASSING_GATE'> {
  readonly repository: (onCleanup: TestContext['after']) => { directory: string; baseSha: string }
  readonly checkResults: (...exitCodes: Array<number | null>) => GateCommandResult[]
}

export function registerProgressDrainCases({ buildPlan, childFailure, dependenciesFor, progressRecorder, DONE, PASS, PASSING_GATE }: ProgressFixtures): void {
  for (const [atMs, name] of [
    [999, 'retains a real child terminal report observed at 999 ms across the cutoff'],
    [1000, 'excludes a real child terminal report observed at 1000 ms before the cutoff timer fires'],
  ] as const) {
    it(name, { timeout: 3000 }, async (t): Promise<void> => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      let now = 0
      t.mock.method(performance, 'now', (): number => now)
      t.mock.method(Date, 'now', (): number => 100_000 + now)
      const reportStarted = Promise.withResolvers<void>()
      const reply = Promise.withResolvers<Awaited<ReturnType<ChildSessionApi['session']['context']>>>()
      const api: ChildSessionApi = { session: {
        create: async () => ({ id: 'observed-child' }),
        prompt: async () => undefined,
        wait: async () => undefined,
        interrupt: async () => assert.fail('An idle child must not be interrupted'),
        context: () => { reportStarted.resolve(); return reply.promise },
      } }
      const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
      const user = new AbortController()
      const { dependencies, gate } = dependenciesFor([], undefined, user.signal)
      const plan = buildPlan()
      const args = { ...plan.args, models: { standard: 'openai/easy' } }
      const progress = progressRecorder()
      const running = runWave({ ...plan, args }, { ...dependencies, runChild: runner.run, progress: progress.recorder })
      try {
        await reportStarted.promise
        user.abort()
        now = atMs
        reply.resolve([{ type: 'assistant', content: [{ type: 'text', get text(): string {
          if (atMs === 999) queueMicrotask((): void => { now = 1000; t.mock.timers.tick(1000) })
          return `\`\`\`json\n${JSON.stringify(DONE.value)}\n\`\`\``
        } }] }])

        const result = await running
        const accepted = atMs === 999
        assert.deepEqual(result.tasks.T1.report, accepted ? DONE.value : null,
          accepted ? 'The report observed before cutoff must survive its later continuation' : 'The cutoff applies before its timer runs')
        assert.equal(result.tasks.T1.reason, accepted ? 'cancelled' : 'phase-drain-unconfirmed')
        assert.equal(result.timings.phases.find((phase) => phase.phase === 'child')?.durationMs, accepted ? 999 : undefined)
        assert.equal(progress.state().steps[0].state, accepted ? 'done' : 'running')
        assert.equal(progress.state().steps[0].endedAt, accepted ? 100_999 : null)
        assert.equal(gate.inputs.length, 0)
      } finally {
        reply.resolve([])
        t.mock.timers.tick(1000)
        await running
      }
    })
  }

  it('retains an accepted child report when the step-end progress update rejects during cancellation', { timeout: 3000 }, async (t): Promise<void> => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0
    t.mock.method(performance, 'now', (): number => now)
    const user = new AbortController()
    const { dependencies, gate } = dependenciesFor([], undefined, user.signal)
    const reading = Promise.withResolvers<void>()
    const report = Promise.withResolvers<Awaited<ReturnType<ChildSessionApi['session']['context']>>>()
    const api: ChildSessionApi = { session: {
      create: async () => ({ id: 'finished-child' }),
      prompt: async () => undefined,
      wait: async () => undefined,
      interrupt: async () => assert.fail('The child is already idle'),
      context: () => { reading.resolve(); return report.promise },
    } }
    const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
    const plan = buildPlan()
    const progress = progressRecorder()
    const update = (change: Parameters<ProgressRecorder['update']>[0]): Promise<void> => {
      if (change(progress.state()).steps[0]?.state === 'done') {
        return Promise.reject(new Error('Cannot write step-end progress'))
      }
      return progress.recorder.update(change)
    }
    const running = runWave({ ...plan, args: { ...plan.args, models: { standard: 'openai/easy' } } }, {
      ...dependencies, runChild: runner.run, progress: { ...progress.recorder, update },
    })
    try {
      await reading.promise
      user.abort()
      now = 999
      report.resolve([{ type: 'assistant', content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(DONE.value)}\n\`\`\`` }] }])

      const result = await running
      assert.deepEqual(result.tasks.T1.report, DONE.value, 'Step-end delivery failure must not discard the accepted report')
      assert.equal(result.tasks.T1.reason, 'cancelled')
      assert.equal(result.timings.phases.find((phase) => phase.phase === 'child')?.durationMs, 999)
      assert.equal(gate.inputs.length, 0)
    } finally {
      report.resolve([])
      t.mock.timers.tick(1000)
      await running
    }
  })

  it('uses the same cutoff decision for a created session in progress and task results', async (t): Promise<void> => {
    let now = 0
    let next = 0
    t.mock.method(performance, 'now', (): number => {
      const sample = now
      now = next
      return sample
    })
    const user = new AbortController()
    const { dependencies } = dependenciesFor([], undefined, user.signal)
    const progress = progressRecorder()
    const started = Promise.withResolvers<ChildRunSpec>()
    const child = Promise.withResolvers<ChildRunResult>()
    const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> => {
      started.resolve(spec)
      return child.promise
    }
    const running = runWave(buildPlan(), { ...dependencies, progress: progress.recorder, runChild })
    const spec = await started.promise
    user.abort()
    now = 999
    next = 1001
    spec.onSessionCreated?.('at-cutoff-boundary')
    spec.onSessionCreated?.('after-cutoff')
    child.resolve(childFailure('cancelled'))

    const result = await running
    const visibleSession = progress.state().steps[0].sessionID
    assert.equal(visibleSession, 'at-cutoff-boundary')
    assert.equal(result.tasks.T1.interruptedPhase?.sessionID, visibleSession, 'Progress and the task result must use the same session observation')
  })

  it('shares one timestamp for real child creation in progress and task results', { timeout: 3000 }, async (t): Promise<void> => {
    let now = 0
    let next = 0
    t.mock.method(performance, 'now', (): number => {
      const sample = now
      now = next
      return sample
    })
    const plan = buildPlan(['before', 'at'])
    const wave = plan.wave.map((task) => ({ ...task, agentType: task.id }))
    const args = { ...plan.args, tasks: wave, models: { standard: 'openai/easy' } }
    const before = Promise.withResolvers<{ id: string }>()
    const at = Promise.withResolvers<{ id: string }>()
    const creating = Promise.withResolvers<void>()
    const creatingAt = Promise.withResolvers<void>()
    const effects: string[] = []
    const api: ChildSessionApi = { session: {
      create: ({ agent }) => {
        if (agent === 'before') { creating.resolve(); return before.promise }
        creatingAt.resolve()
        return at.promise
      },
      prompt: async () => { effects.push('prompt') },
      wait: async () => { effects.push('wait') },
      interrupt: async () => { effects.push('interrupt') },
      context: async () => { effects.push('context'); return [] },
    } }
    const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
    const user = new AbortController()
    const { dependencies } = dependenciesFor([], undefined, user.signal)
    const progress = progressRecorder()
    const running = runWave({ ...plan, args, wave }, { ...dependencies, runChild: runner.run, progress: progress.recorder })
    await Promise.all([creating.promise, creatingAt.promise])
    user.abort()
    now = 999
    next = 1000
    before.resolve({ id: 'created-before-cutoff' })
    at.resolve({ id: 'created-at-cutoff' })

    const result = await running

    assert.equal(result.tasks.before.interruptedPhase?.sessionID, 'created-before-cutoff')
    assert.equal(progress.state().steps.find((step) => step.taskID === 'before')?.sessionID, 'created-before-cutoff',
      'Progress must retain the same pre-cutoff session as the task result')
    assert.equal(result.tasks.at.interruptedPhase?.sessionID, undefined)
    assert.equal(progress.state().steps.find((step) => step.taskID === 'at')?.sessionID, null)
    assert.deepEqual(effects, [], 'Crossing the cutoff must not start child effects')
  })

  it('does not verify a reviewed task when cancellation arrives during progress removal', async (): Promise<void> => {
    const user = new AbortController()
    const { dependencies } = dependenciesFor([DONE, PASS], PASSING_GATE, user.signal)
    const removing = Promise.withResolvers<void>()
    const removed = Promise.withResolvers<void>()
    const progress: ProgressRecorder = {
      update: async () => undefined,
      remove: () => { removing.resolve(); return removed.promise },
    }
    const running = runWave(buildPlan(), { ...dependencies, progress })
    await removing.promise
    user.abort()
    removed.resolve()

    const result = await running
    assert.equal(result.status, 'aborted')
    assert.equal(result.reason, 'cancelled')
    assert.equal(result.tasks.T1.state, 'reviewed')
    assert.equal(result.gate, PASSING_GATE)
  })

  it('retains concurrent cancellation during progress removal after unsafe Gate cleanup', async (): Promise<void> => {
    const user = new AbortController()
    const unsafeGate: GateResult = {
      reason: 'shell-cleanup-unconfirmed', passed: false, headMoved: true, headSha: 'changed-head',
      commands: [], changedPaths: null, unattributed: null, gitErrors: { status: 'Status omitted' },
    }
    const { dependencies } = dependenciesFor([DONE, PASS], unsafeGate, user.signal)
    const removing = Promise.withResolvers<void>()
    const removed = Promise.withResolvers<void>()
    const progress: ProgressRecorder = {
      update: async () => undefined,
      remove: () => { removing.resolve(); return removed.promise },
    }
    const running = runWave(buildPlan(), { ...dependencies, progress })
    await removing.promise
    user.abort()
    removed.resolve()

    const result = await running
    assert.equal(result.cancelled, true)
    assert.equal(result.reason, 'shell-cleanup-unconfirmed')
    assert.equal(result.gate, unsafeGate)
  })

  it('keeps a peer error when cancellation arrives during final progress removal', { timeout: 3000 }, async (): Promise<void> => {
    const user = new AbortController()
    const { dependencies, gate } = dependenciesFor([], undefined, user.signal)
    const peer = Promise.withResolvers<ChildRunResult>()
    const review = Promise.withResolvers<ChildRunResult>()
    const reviewing = Promise.withResolvers<void>()
    const removing = Promise.withResolvers<void>()
    const removed = Promise.withResolvers<void>()
    let removals = 0
    let lateUpdates = 0
    const progress: ProgressRecorder = {
      update: async (): Promise<void> => { if (removals > 0) lateUpdates += 1 },
      remove: (): Promise<void> => { removals += 1; removing.resolve(); return removed.promise },
    }
    const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> => {
      if (spec.slotKey === 'peer:implement:0') return peer.promise
      if (spec.agent !== 'code-reviewer') return Promise.resolve(DONE)
      spec.onSessionCreated?.('stalled-reviewer')
      reviewing.resolve()
      return review.promise
    }
    const error = new Error('peer transport rejected')
    const running = runWave(buildPlan(['peer', 'stalled']), { ...dependencies, progress, runChild })
    const outcome = Promise.allSettled([running]).then(([result]) => result)
    try {
      await reviewing.promise
      peer.reject(error)
      await removing.promise
      user.abort()
      review.resolve(PASS)
      await new Promise<void>((resolve) => setImmediate(resolve))
      removed.resolve()

      const settled = await outcome
      assert.equal(settled.status, 'fulfilled', 'Cancellation during removal must outrank the peer rejection')
      assert.equal(settled.value.reason, 'cancelled')
      assert.equal(settled.value.tasks.peer.reason, error.message)
      assert.equal(settled.value.tasks.stalled.reason, 'phase-drain-unconfirmed')
      assert.equal(settled.value.tasks.stalled.interruptedPhase?.sessionID, 'stalled-reviewer')
      assert.deepEqual(settled.value.tasks.stalled.report, DONE.value)
      assert.equal(settled.value.gate, null)
      assert.equal(gate.inputs.length, 0)
      assert.equal(removals, 1)
      assert.equal(lateUpdates, 0)
    } finally {
      review.resolve(PASS)
      removed.resolve()
      await outcome
    }
  })

  it('retains prompted hard custody when cancellation arrives during final progress removal', { timeout: 3000 }, async (): Promise<void> => {
    const user = new AbortController()
    const plan = buildPlan(['peer', 'hard'])
    const wave = [plan.wave[0], { ...plan.wave[1], tier: 'hard', agentType: 'hard-child' }]
    const args = { ...plan.args, tasks: wave, models: { standard: 'openai/easy', hard: 'openai/hard' } }
    const { dependencies, gate } = dependenciesFor([], undefined, user.signal)
    const peer = Promise.withResolvers<ChildRunResult>()
    const waiting = Promise.withResolvers<void>()
    const idle = Promise.withResolvers<void>()
    const interrupt = Promise.withResolvers<void>()
    const interrupting = Promise.withResolvers<void>()
    const removing = Promise.withResolvers<void>()
    const removed = Promise.withResolvers<void>()
    let removals = 0
    let lateUpdates = 0
    const api: ChildSessionApi = { session: {
      create: async ({ agent }) => ({ id: agent }),
      prompt: async () => undefined,
      wait: () => { waiting.resolve(); return idle.promise },
      interrupt: () => { interrupting.resolve(); return interrupt.promise },
      context: async () => [],
    } }
    const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
    const progress: ProgressRecorder = {
      update: async (): Promise<void> => { if (removals > 0) lateUpdates += 1 },
      remove: (): Promise<void> => { removals += 1; removing.resolve(); return removed.promise },
    }
    const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> =>
      spec.agent === 'hard-child' ? runner.run(spec) : peer.promise
    const outcome = runWave({ ...plan, wave, args }, { ...dependencies, progress, runChild })
    const error = new Error('peer rejected before removal')
    const checkpoint = (): Promise<undefined> => new Promise((resolve) => setImmediate(resolve, undefined))
    try {
      await waiting.promise
      peer.reject(error)
      await removing.promise
      user.abort()
      await interrupting.promise
      removed.resolve()
      const earlyResult = await Promise.race([outcome, checkpoint()])
      interrupt.reject(new Error('interrupt reply lost'))

      const result = await outcome
      assert.equal(result.reason, 'child-cleanup-unconfirmed')
      assert.equal(earlyResult, undefined, 'Removal must not finish the wave before hard cleanup settles')
      assert.equal(result.cancelled, true)
      assert.equal(result.tasks.peer.reason, error.message)
      assert.deepEqual(result.tasks.hard.interruptedPhase, {
        phase: 'implement', round: 0, sessionID: 'hard-child', operation: 'wait',
        trigger: 'cancelled', interruptError: 'interrupt reply lost',
      })
      assert.equal(result.tasks.hard.reason, 'child-cleanup-unconfirmed')
      assert.equal(result.timings.phases.some((phase) => phase.phase === 'child' && phase.taskID === 'hard'), false)
      assert.equal(result.gate, null)
      assert.equal(gate.inputs.length, 0)
      assert.equal(removals, 1)
      assert.equal(lateUpdates, 0)
    } finally {
      idle.resolve()
      interrupt.resolve()
      removed.resolve()
      await outcome
    }
  })

  it('waits for hard custody when cancelled progress removal rejects', { timeout: 3000 }, async (t): Promise<void> => {
    t.mock.method(performance, 'now', (): number => 0)
    const user = new AbortController()
    const { dependencies, gate } = dependenciesFor([], undefined, user.signal)
    const peer = Promise.withResolvers<ChildRunResult>()
    const hard = Promise.withResolvers<ChildRunResult>()
    const prompted = Promise.withResolvers<ChildRunSpec>()
    const removing = Promise.withResolvers<void>()
    const removed = Promise.withResolvers<void>()
    const error = new Error('peer rejected before removal')
    const progress = progressRecorder()
    const remove = async (): Promise<void> => {
      await progress.recorder.remove()
      removing.resolve()
      await removed.promise
    }
    const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> => {
      if (spec.slotKey === 'peer:implement:0') return peer.promise
      spec.onObservation?.({ kind: 'prompt-sent', sessionID: 'hard-child', atMs: 0 })
      prompted.resolve(spec)
      return hard.promise
    }
    const plan = buildPlan(['peer', 'hard'])
    const running = runWave(plan, { ...dependencies, progress: { ...progress.recorder, remove }, runChild })
    const outcome = Promise.allSettled([running]).then(([settled]) => settled)
    try {
      const spec = await prompted.promise
      peer.reject(error)
      await removing.promise
      user.abort()
      const cleanup = { sessionID: 'hard-child', atMs: 0, trigger: 'cancelled' }
      spec.onObservation?.({ ...cleanup, kind: 'cleanup-started', deadlineMs: 1000 })
      removed.reject(new Error('progress removal failed'))
      const checkpoint = new Promise<undefined>((resolve) => setImmediate(resolve, undefined))
      const early = await Promise.race([outcome, checkpoint])
      spec.onObservation?.({ ...cleanup, kind: 'cleanup-unconfirmed', interruptError: 'interrupt reply lost' })

      assert.equal(early, undefined, 'Failed removal must not finish the wave before hard cleanup settles')
      const settled = await outcome
      assert.equal(settled.status, 'fulfilled')
      assert.equal(settled.value.reason, 'child-cleanup-unconfirmed')
      assert.equal(settled.value.cancelled, true)
      assert.equal(settled.value.tasks.peer.reason, error.message)
      assert.equal(settled.value.tasks.hard.interruptedPhase?.interruptError, 'interrupt reply lost')
      assert.equal(gate.inputs.length, 0)
      assert.equal(progress.removals(), 1)
    } finally {
      hard.resolve(childFailure('cancelled'))
      removed.resolve()
      await outcome
    }
  })

  it('finalises unsafe custody independently of a settled child phase', { timeout: 3000 }, async (t): Promise<void> => {
    t.mock.method(performance, 'now', (): number => 0)
    const user = new AbortController()
    const { dependencies, gate } = dependenciesFor([], undefined, user.signal)
    const removing = Promise.withResolvers<void>()
    const removed = Promise.withResolvers<void>()
    const started = Promise.withResolvers<ChildRunSpec>()
    const progress: ProgressRecorder = {
      update: async () => undefined,
      remove: () => { removing.resolve(); return removed.promise },
    }
    const runChild = async (spec: ChildRunSpec): Promise<ChildRunResult> => {
      const child = { sessionID: 'hard-child', atMs: 0 }
      spec.onObservation?.({ ...child, kind: 'prompt-sent' })
      spec.onObservation?.({ ...child, kind: 'prompt-accepted' })
      started.resolve(spec)
      return { ok: false, reason: 'session-error: phase failed', sessionID: child.sessionID }
    }
    const plan = buildPlan()
    const args = { ...plan.args, models: { standard: 'openai/hard' } }
    const running = runWave({ ...plan, args }, { ...dependencies, runChild, progress })
    try {
      const spec = await started.promise
      await removing.promise
      user.abort()
      const cleanup = { sessionID: 'hard-child', atMs: 0, trigger: 'cancelled' }
      spec.onObservation?.({ ...cleanup, kind: 'cleanup-started', deadlineMs: 1000 })
      spec.onObservation?.({ ...cleanup, kind: 'cleanup-unconfirmed', interruptError: 'interrupt reply lost' })
      removed.resolve()

      const result = await running
      assert.equal(result.reason, 'child-cleanup-unconfirmed')
      assert.deepEqual(result.tasks.T1.interruptedPhase, {
        phase: 'implement', round: 0, sessionID: 'hard-child', operation: 'wait',
        trigger: 'cancelled', interruptError: 'interrupt reply lost',
      }, 'Unsafe custody must not require an unsettled phase result')
      assert.equal(result.tasks.T1.reason, 'child-cleanup-unconfirmed')
      assert.equal(gate.inputs.length, 0)
    } finally {
      removed.resolve()
      await running
    }
  })

  it('does not report unsafe hard custody when idle precedes late cancellation during progress removal', { timeout: 3000 }, async (t): Promise<void> => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0
    t.mock.method(performance, 'now', (): number => now)
    const user = new AbortController()
    const { dependencies, gate } = dependenciesFor([], undefined, user.signal)
    const peer = Promise.withResolvers<ChildRunResult>()
    const waiting = Promise.withResolvers<void>()
    const idle = Promise.withResolvers<void>()
    const idleObserved = Promise.withResolvers<void>()
    const removing = Promise.withResolvers<void>()
    const removed = Promise.withResolvers<void>()
    let interrupts = 0
    let reports = 0
    const api: ChildSessionApi = { session: {
      create: async () => ({ id: 'hard-child' }),
      prompt: async () => undefined,
      wait: () => { waiting.resolve(); return idle.promise },
      interrupt: async () => { interrupts += 1 },
      context: async () => { reports += 1; return [] },
    } }
    const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
    const plan = buildPlan(['peer', 'hard'])
    const wave = [plan.wave[0], { ...plan.wave[1], tier: 'hard' }]
    const args = { ...plan.args, models: { standard: 'openai/easy', hard: 'openai/hard' } }
    const progress = progressRecorder()
    const remove = async (): Promise<void> => {
      await progress.recorder.remove()
      removing.resolve()
      await removed.promise
    }
    const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> => spec.model === 'openai/hard' ? runner.run({
      ...spec,
      onObservation(observation): void {
        spec.onObservation?.(observation)
        if (observation.kind === 'idle') idleObserved.resolve()
      },
    }) : peer.promise
    const running = runWave({ ...plan, wave, args }, { ...dependencies, runChild, progress: { ...progress.recorder, remove } })
    const outcome = Promise.allSettled([running]).then(([result]) => result)
    const error = new Error('Peer rejected before removal')
    try {
      await waiting.promise
      peer.reject(error)
      await removing.promise
      now = 1050
      idle.resolve()
      await idleObserved.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      now = 1100
      user.abort()
      removed.resolve()

      const result = await outcome
      assert.equal(result.status, 'fulfilled')
      assert.equal(result.value.reason, 'cancelled', 'Idle before cancellation must not be reported as unsafe custody')
      assert.equal(result.value.tasks.peer.reason, error.message)
      assert.equal(result.value.tasks.hard.reason, 'phase-drain-unconfirmed')
      assert.equal(result.value.timings.phases.some((phase) => phase.phase === 'child' && phase.taskID === 'hard'), false)
      assert.equal(progress.state().steps.find((step) => step.taskID === 'hard')?.state, 'running')
      assert.equal(interrupts, 0)
      assert.equal(reports, 0)
      assert.equal(gate.inputs.length, 0)
    } finally {
      idle.resolve()
      removed.resolve()
      await outcome
    }
  })

  const unreadablePeerRejection = {
    [Symbol.toPrimitive](): never { throw new Error('peer rejection cannot be formatted') },
  }

  it('returns a structured cancellation when the peer rejection cannot be formatted', async (): Promise<void> => {
    const user = new AbortController()
    const { dependencies } = dependenciesFor([], undefined, user.signal)
    const runChild = (): Promise<ChildRunResult> => Promise.reject(unreadablePeerRejection)
    const progress: ProgressRecorder = {
      update: async (): Promise<void> => undefined,
      remove: async (): Promise<void> => user.abort(),
    }

    const [settled] = await Promise.allSettled([runWave(buildPlan(), { ...dependencies, progress, runChild })])

    assert.equal(settled.status, 'fulfilled', settled.status === 'rejected' ? settled.reason.message : undefined)
    assert.equal(settled.value.reason, 'cancelled')
    assert.equal(settled.value.tasks.T1.reason, 'Rejection has no readable message')
  })

  it('rethrows the original peer rejection without formatting it when removal does not cancel', async (): Promise<void> => {
    const { dependencies } = dependenciesFor([])
    const progress = progressRecorder()
    const runChild = (): Promise<ChildRunResult> => Promise.reject(unreadablePeerRejection)

    const [settled] = await Promise.allSettled([runWave(buildPlan(), { ...dependencies, progress: progress.recorder, runChild })])

    assert.equal(settled.status, 'rejected')
    assert.equal(settled.reason, unreadablePeerRejection)
    assert.equal(progress.removals(), 1)
  })
}

export function registerCheckDrainCases({ buildPlan, childFailure, dependenciesFor, progressRecorder, DONE, PASS, repository, checkResults }: CheckFixtures): void {
  it('closes peer admission at the accepted child rejection timestamp before continuations', { timeout: 3000 }, async (t): Promise<void> => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0
    t.mock.method(performance, 'now', (): number => now)
    const rejected = Promise.withResolvers<ChildRunSpec>()
    const peer = Promise.withResolvers<ChildRunSpec>()
    const rejection = Promise.withResolvers<ChildRunResult>()
    const completion = Promise.withResolvers<ChildRunResult>()
    const error = new Error('Original child rejection')
    const { dependencies, gate } = dependenciesFor([])
    const plan = buildPlan(['rejecting', 'peer'])
    const wave = [plan.wave[0], { ...plan.wave[1], checks: ['peer check'] }]
    const checks: string[] = []
    const runChecks = async (input: ChecksInput): Promise<readonly GateCommandResult[]> => {
      checks.push(...input.commands)
      return checkResults(0)
    }
    const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> => {
      if (spec.slotKey === 'rejecting:implement:0') { rejected.resolve(spec); return rejection.promise }
      peer.resolve(spec)
      return completion.promise
    }
    const running = runWave({ ...plan, wave }, { ...dependencies, runChild, runChecks })
    const outcome = Promise.allSettled([running]).then(([result]) => result)

    const [rejectedSpec, peerSpec] = await Promise.all([rejected.promise, peer.promise])
    now = 100
    rejection.reject(error)
    rejectedSpec.onTerminal?.({ status: 'rejected', reason: error, atMs: now })
    now = 101
    const closed = peerSpec.admissionSignal?.aborted
    const observedBeforeCutoff = peerSpec.isObserving?.(1099)
    const observedAtCutoff = peerSpec.isObserving?.(1100)
    completion.resolve(DONE)

    const result = await outcome
    assert.equal(closed, true, 'An accepted rejection must close peer admission before yielding')
    assert.equal(observedBeforeCutoff, true)
    assert.equal(observedAtCutoff, false, 'The cutoff must start at the accepted rejection timestamp')
    assert.deepEqual(checks, [], 'Closed admission must prevent the next peer phase')
    assert.equal(gate.inputs.length, 0)
    assert.equal(result.status, 'rejected')
    assert.equal(result.reason, error)
  })

  it('retains an easy transport failure observed before its rejection continuation crosses the cutoff', { timeout: 3000 }, async (t): Promise<void> => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0
    t.mock.method(performance, 'now', (): number => now)
    const plan = buildPlan(['shell', 'easy'])
    const wave = [{ ...plan.wave[0], checks: ['check'] }, { ...plan.wave[1], agentType: 'easy-child' }]
    const args = { ...plan.args, tasks: wave, models: { standard: 'openai/easy' } }
    const prompting = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    const { dependencies } = dependenciesFor([])
    const progress = progressRecorder()
    const api: ChildSessionApi = { session: {
      create: async () => ({ id: 'easy-child' }),
      prompt: () => { prompting.resolve(); return reply.promise },
      wait: async () => assert.fail('A failed prompt must not start a wait'),
      interrupt: async () => assert.fail('Shell admission must not interrupt the child'),
      context: async () => assert.fail('A failed prompt must not read a report'),
    } }
    const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
    const runChecks = async ({ admission }: ChecksInput): Promise<readonly GateCommandResult[]> => {
      await prompting.promise
      admission?.abort()
      closed.resolve()
      return [{ command: 'check', exitCode: null, outputTail: '', reason: 'shell-cleanup-unconfirmed' }]
    }
    const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> =>
      spec.agent === 'easy-child' ? runner.run(spec) : Promise.resolve(DONE)
    const running = runWave({ ...plan, wave, args }, { ...dependencies, runChild, runChecks, progress: progress.recorder })
    try {
      await closed.promise
      now = 999
      reply.reject(new Error('prompt response lost'))
      queueMicrotask((): void => { now = 1000; t.mock.timers.tick(1000) })

      const result = await running
      assert.equal(result.reason, 'shell-cleanup-unconfirmed')
      assert.equal(result.tasks.easy.reason, 'session-error: prompt response lost', 'A terminal transport failure observed before cutoff must not be discarded')
      assert.equal(result.timings.phases.find((phase) => phase.phase === 'child' && phase.taskID === 'easy')?.durationMs, 999)
      assert.equal(progress.state().steps.find((step) => step.taskID === 'easy')?.state, 'failed')
    } finally {
      reply.resolve()
      t.mock.timers.tick(1000)
      await running
    }
  })

  for (const operation of ['prompt', 'wait'] as const) {
    for (const atMs of [999, 1000] as const) {
      it(`${atMs === 999 ? 'retains' : 'excludes'} exact hard ${operation} absence observed at ${atMs} ms`, { timeout: 3000 }, async (t): Promise<void> => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        let now = 0
        t.mock.method(performance, 'now', (): number => now)
        t.mock.method(Date, 'now', (): number => 100_000 + now)
        const plan = buildPlan(['shell', 'hard'])
        const wave = [{ ...plan.wave[0], checks: ['check'] }, { ...plan.wave[1], tier: 'hard' }]
        const args = { ...plan.args, tasks: wave, models: { standard: 'openai/easy', hard: 'openai/hard' } }
        const started = Promise.withResolvers<void>()
        const reply = Promise.withResolvers<void>()
        const closed = Promise.withResolvers<void>()
        const child = Promise.withResolvers<ChildRunResult>()
        const progress = progressRecorder()
        const { dependencies, gate } = dependenciesFor([])
        const calls: string[] = []
        const idleTimes: number[] = []
        const terminals: ChildTerminal[] = []
        const call = (method: typeof operation): Promise<void> => {
          calls.push(method)
          if (method !== operation) return Promise.resolve()
          started.resolve()
          return reply.promise
        }
        const api: ChildSessionApi = { session: {
          create: async () => ({ id: 'hard-child' }),
          prompt: () => call('prompt'),
          wait: () => call('wait'),
          interrupt: async () => { calls.push('interrupt') },
          context: async () => { calls.push('context'); return [] },
        } }
        const semaphore = createSlotSemaphore(1, async () => true)
        const runner = createChildSessionRunner({ api, semaphore, hardModel: 'openai/hard', timeoutSeconds: 10 })
        let terminalsBeforeContinuation: number | undefined
        const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> => {
          if (spec.model !== 'openai/hard') return Promise.resolve(DONE)
          child.resolve(runner.run({
            ...spec,
            onObservation(observation): void {
              spec.onObservation?.(observation)
              if (observation.kind !== 'idle') return
              idleTimes.push(observation.atMs)
              now = 1000
              if (atMs === 999) t.mock.timers.tick(1000)
              queueMicrotask((): void => { terminalsBeforeContinuation = terminals.length })
            },
            onTerminal(terminal): void {
              terminals.push(terminal)
              spec.onTerminal?.(terminal)
            },
          }))
          return child.promise
        }
        const runChecks = async ({ admission }: ChecksInput): Promise<readonly GateCommandResult[]> => {
          await started.promise
          admission?.abort()
          closed.resolve()
          return [{ command: 'check', exitCode: null, outputTail: '', reason: 'shell-cleanup-unconfirmed' }]
        }
        const running = runWave({ ...plan, wave, args }, { ...dependencies, runChild, runChecks, progress: progress.recorder })
        try {
          await closed.promise
          now = atMs
          reply.reject(Object.assign(new Error('Session not found'), { _tag: 'Session.NotFoundError', sessionID: 'hard-child' }))

          const result = await running
          const accepted = atMs === 999
          const failure = { ok: false, reason: 'session-error: Session not found', sessionID: 'hard-child' }
          assert.equal(result.tasks.hard.reason, accepted ? failure.reason : 'phase-drain-unconfirmed',
            accepted ? 'Exact absence observed before the cutoff must settle the task' : 'Exact absence at the cutoff must not settle the task')
          assert.equal(result.reason, 'shell-cleanup-unconfirmed')
          assert.deepEqual(await child.promise, failure)
          assert.deepEqual(idleTimes, [atMs])
          assert.deepEqual(terminals, [{ status: 'fulfilled', value: failure, outcome: 'failure', atMs }])
          assert.equal(terminalsBeforeContinuation, 1, 'Exact absence must publish before yielding to the next continuation')
          const timing = result.timings.phases.find((phase) => phase.phase === 'child' && phase.taskID === 'hard')
          assert.equal(timing?.durationMs, accepted ? atMs : undefined)
          assert.equal(timing?.outcome, accepted ? 'failure' : undefined)
          const step = progress.state().steps.find(({ taskID }) => taskID === 'hard')
          assert.equal(step?.state, accepted ? 'failed' : 'running')
          assert.equal(step?.endedAt, accepted ? 100_999 : null)
          assert.deepEqual(calls, operation === 'prompt' ? ['prompt'] : ['prompt', 'wait'])
          assert.equal(gate.inputs.length, 0)
        } finally {
          reply.resolve()
          t.mock.timers.tick(1000)
          await running
        }
      })
    }
  }

  for (const [name, mode] of [
    ['retains both review rounds when a correction passes fresh checks and Gate', 'open'],
    ['retains a correction PASS observed at 999 ms without reopening verification', 'cutoff-pass'],
    ['does not open another correction when a correction FAIL arrives after admission closes', 'cutoff-fail'],
  ] as const) {
    it(name, { timeout: 3000 }, async (t): Promise<void> => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      let now = 0
      t.mock.method(performance, 'now', (): number => now)
      const user = new AbortController()
      const { dependencies, gate } = dependenciesFor([], undefined, user.signal)
      const progress = progressRecorder()
      const plan = buildPlan()
      const wave = [{ ...plan.wave[0], checks: ['current-check'] }]
      const args = { ...plan.args, tasks: wave, models: { standard: 'openai/easy' }, reviewTier: 'standard' }
      const reportStarted = Promise.withResolvers<void>()
      const reply = Promise.withResolvers<Awaited<ReturnType<ChildSessionApi['session']['context']>>>()
      const firstFail = { verdict: 'FAIL', findings: ['Fix the first attempt'] }
      const finalReview = mode === 'cutoff-fail' ? { verdict: 'FAIL', findings: ['Still unresolved'] } : PASS.value
      const reports: Readonly<Record<string, unknown>>[] = [
        { ...DONE.value, tddEvidence: 'original evidence' }, firstFail,
        { ...DONE.value, tddEvidence: 'fresh correction evidence' }, finalReview,
      ]
      const events: string[] = []
      const reviewPrompts: string[] = []
      let children = 0
      const api: ChildSessionApi = { session: {
        create: async () => ({ id: `child-${children++}` }),
        prompt: async ({ sessionID, text }) => {
          events.push(`prompt:${sessionID}`)
          if (sessionID === 'child-1' || sessionID === 'child-3') reviewPrompts.push(text)
        },
        wait: async () => undefined,
        interrupt: async () => assert.fail('An idle reviewer must not be interrupted'),
        context: async ({ sessionID }) => {
          if (sessionID === 'child-3') { reportStarted.resolve(); return reply.promise }
          const report = reports[Number(sessionID.slice('child-'.length))]
          return [{ type: 'assistant', content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` }] }]
        },
      } }
      const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
      const runChecks = async (input: ChecksInput): Promise<readonly GateCommandResult[]> => {
        events.push(`check:${input.commands.join(',')}`)
        return checkResults(0)
      }
      const runGate = (input: GateInput): Promise<GateResult> => {
        events.push('gate')
        return dependencies.runGate(input)
      }
      const running = runWave({ ...plan, wave, args }, { ...dependencies, runChild: runner.run, runChecks, runGate, progress: progress.recorder })
      try {
        await reportStarted.promise
        if (mode !== 'open') {
          user.abort()
          now = 999
        }
        reply.resolve([{ type: 'assistant', content: [{ type: 'text', get text(): string {
          if (mode !== 'open') queueMicrotask((): void => { now = 1000; t.mock.timers.tick(1000) })
          return `\`\`\`json\n${JSON.stringify(finalReview)}\n\`\`\``
        } }] }])

        const result = await running
        const expectedEvents = ['prompt:child-0', 'check:current-check', 'prompt:child-1', 'prompt:child-2', 'check:current-check', 'prompt:child-3']
        if (mode === 'open') expectedEvents.push('gate')
        assert.deepEqual(events, expectedEvents)
        assert.deepEqual(result.tasks.T1.reviews, [firstFail, finalReview], 'The correction verdict must not replace the first verdict')
        assert.equal(result.tasks.T1.rounds, 1)
        assert.deepEqual(result.tasks.T1.priorTddEvidence, [{ round: 0, sessionID: 'child-0', evidence: '"original evidence"', truncated: false }])
        assert.match(reviewPrompts[1], /fresh correction evidence/)
        assert.equal(result.tasks.T1.report?.tddEvidence, 'fresh correction evidence')
        assert.equal(result.tasks.T1.state, mode === 'open' ? 'verified' : 'blocked')
        assert.equal(gate.inputs.length, mode === 'open' ? 1 : 0)
        if (mode === 'open') assert.equal(result.gate?.passed, true)
        else assert.equal(result.gate, null)
        const timings = result.timings.phases.flatMap((phase) => phase.phase === 'child' && phase.childPhase === 'review'
          ? [{ round: phase.round, outcome: phase.outcome, failureKind: phase.failureKind, durationMs: phase.durationMs }] : [])
        assert.deepEqual(timings, [
          { round: 0, outcome: 'failure', failureKind: 'review-verdict', durationMs: 0 },
          { round: 1, outcome: mode === 'cutoff-fail' ? 'failure' : 'success',
            failureKind: mode === 'cutoff-fail' ? 'review-verdict' : undefined, durationMs: mode === 'open' ? 0 : 999 },
        ])
        assert.deepEqual(progress.state().steps.filter((step) => step.phase === 'review').map((step) => step.state), ['done', 'done'])
      } finally {
        reply.resolve([])
        t.mock.timers.tick(1000)
        await running
      }
    })
  }

  it('retains hard custody across the cutoff when progress removal is cancelled', { timeout: 3000 }, async (t): Promise<void> => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0
    t.mock.method(performance, 'now', (): number => now)
    const plan = buildPlan(['shell', 'hard'])
    const wave = [{ ...plan.wave[0], checks: ['check'] }, { ...plan.wave[1], tier: 'hard', agentType: 'hard-child' }]
    const args = { ...plan.args, tasks: wave, models: { standard: 'openai/easy', hard: 'openai/hard' } }
    const waiting = Promise.withResolvers<void>()
    const idle = Promise.withResolvers<void>()
    const admissionClosed = Promise.withResolvers<void>()
    const removing = Promise.withResolvers<void>()
    const removed = Promise.withResolvers<void>()
    const interrupted = Promise.withResolvers<void>()
    const user = new AbortController()
    const { dependencies, gate } = dependenciesFor([], undefined, user.signal)
    const api: ChildSessionApi = { session: {
      create: async () => ({ id: 'hard-child' }),
      prompt: async () => undefined,
      wait: () => { waiting.resolve(); return idle.promise },
      interrupt: async () => { interrupted.resolve() },
      context: async () => assert.fail('The stalled hard child must not read a report'),
    } }
    const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
    const progress: ProgressRecorder = {
      update: async () => undefined,
      remove: () => { removing.resolve(); return removed.promise },
    }
    const runChecks = async ({ admission }: ChecksInput): Promise<readonly GateCommandResult[]> => {
      await waiting.promise
      admission?.abort()
      admissionClosed.resolve()
      return [{ command: 'check', exitCode: null, outputTail: '', reason: 'shell-cleanup-unconfirmed' }]
    }
    const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> =>
      spec.agent === 'hard-child' ? runner.run(spec) : Promise.resolve(DONE)
    const running = runWave({ ...plan, wave, args }, { ...dependencies, runChild, runChecks, progress })
    try {
      await admissionClosed.promise
      now = 1000
      t.mock.timers.tick(1000)
      await removing.promise
      user.abort()
      await interrupted.promise
      removed.resolve()

      const result = await running
      assert.equal(result.reason, 'shell-cleanup-unconfirmed')
      assert.equal(result.tasks.hard.reason, 'child-cleanup-unconfirmed', 'Closing result observation must not discard still-prompted custody')
      assert.deepEqual(result.tasks.hard.interruptedPhase, {
        phase: 'implement', round: 0, operation: 'wait', sessionID: 'hard-child', trigger: 'cancelled',
      })
      assert.equal(result.timings.phases.some((phase) => phase.phase === 'child' && phase.taskID === 'hard'), false)
      assert.equal(gate.inputs.length, 0)
    } finally {
      idle.resolve()
      removed.resolve()
      await running
    }
  })

  it('keeps hard idle timestamped before the deadline when the next clock sample crosses it', { timeout: 3000 }, async (t): Promise<void> => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0
    let nextSample = 0
    t.mock.method(performance, 'now', (): number => {
      const sample = now
      now = nextSample
      return sample
    })
    const waiting = Promise.withResolvers<void>()
    const idle = Promise.withResolvers<void>()
    const interruptStarted = Promise.withResolvers<void>()
    const api: ChildSessionApi = { session: {
      create: async () => ({ id: 'hard-child' }),
      prompt: async () => undefined,
      wait: () => { waiting.resolve(); return idle.promise },
      interrupt: async () => { interruptStarted.resolve() },
      context: async () => [],
    } }
    const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 0 })
    const { dependencies } = dependenciesFor([])
    const plan = buildPlan()
    const args = { ...plan.args, models: { standard: 'openai/hard' } }
    const running = runWave({ ...plan, args }, { ...dependencies, runChild: runner.run })
    try {
      await waiting.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      t.mock.timers.tick(1)
      await interruptStarted.promise

      now = 999
      nextSample = 1001
      idle.resolve()

      const result = await running
      assert.equal(result.status, 'completed')
      assert.equal(result.tasks.T1.reason, 'child-timeout')
    } finally {
      idle.resolve()
      await running
    }
  })

  it('retains real hard cleanup confirmed at 999 ms before its continuation crosses the cutoff', { timeout: 3000 }, async (t): Promise<void> => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0
    t.mock.method(performance, 'now', (): number => now)
    t.mock.method(Date, 'now', (): number => 100_000 + now)
    const waiting = Promise.withResolvers<void>()
    const idle = Promise.withResolvers<void>()
    const interrupting = Promise.withResolvers<void>()
    const api: ChildSessionApi = { session: {
      create: async () => ({ id: 'hard-child' }),
      prompt: async () => undefined,
      wait: () => { waiting.resolve(); return idle.promise },
      interrupt: async () => { interrupting.resolve() },
      context: async () => assert.fail('Cancelled cleanup must not read a report'),
    } }
    const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
    const user = new AbortController()
    const { dependencies, gate } = dependenciesFor([], undefined, user.signal)
    const progress = progressRecorder()
    const plan = buildPlan()
    const args = { ...plan.args, models: { standard: 'openai/hard' } }
    const running = runWave({ ...plan, args }, { ...dependencies, runChild: runner.run, progress: progress.recorder })
    try {
      await waiting.promise
      user.abort()
      await interrupting.promise
      now = 999
      idle.resolve()
      queueMicrotask((): void => { now = 1000; t.mock.timers.tick(1000) })

      const result = await running
      assert.equal(result.tasks.T1.reason, 'cancelled', 'A decisive idle proof at 999 ms must settle the child result')
      assert.equal(result.tasks.T1.interruptedPhase, undefined)
      const timing = result.timings.phases.find((phase) => phase.phase === 'child')
      assert.equal(timing?.durationMs, 999)
      assert.equal(timing.outcome, 'cancelled')
      assert.equal(progress.state().steps[0].state, 'failed')
      assert.equal(progress.state().steps[0].endedAt, 100_999)
      assert.equal(gate.inputs.length, 0)
    } finally {
      idle.resolve()
      t.mock.timers.tick(1000)
      await running
    }
  })

  it('does not backdate real hard cleanup that starts at the cutoff after earlier idle', { timeout: 3000 }, async (t): Promise<void> => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0
    t.mock.method(performance, 'now', (): number => now)
    const plan = buildPlan(['shell', 'hard'])
    const wave = [{ ...plan.wave[0], checks: ['check'] }, { ...plan.wave[1], tier: 'hard' }]
    const args = { ...plan.args, models: { standard: 'openai/easy', hard: 'openai/hard' } }
    const waiting = Promise.withResolvers<void>()
    const idle = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    const user = new AbortController()
    const { dependencies } = dependenciesFor([], undefined, user.signal)
    const progress = progressRecorder()
    const api: ChildSessionApi = { session: {
      create: async () => ({ id: 'hard-child' }),
      prompt: async () => undefined,
      wait: () => { waiting.resolve(); return idle.promise },
      interrupt: async () => undefined,
      context: async () => assert.fail('Cancelled cleanup must not read a report'),
    } }
    const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
    const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> =>
      spec.model === 'openai/hard' ? runner.run(spec) : Promise.resolve(DONE)
    const runChecks = async ({ admission }: ChecksInput): Promise<readonly GateCommandResult[]> => {
      await waiting.promise
      admission?.abort()
      closed.resolve()
      return [{ command: 'check', exitCode: null, outputTail: '', reason: 'shell-cleanup-unconfirmed' }]
    }
    const running = runWave({ ...plan, wave, args }, { ...dependencies, runChild, runChecks, progress: progress.recorder })
    try {
      await closed.promise
      now = 999
      idle.resolve()
      queueMicrotask((): void => { now = 1000; user.abort() })

      const result = await running
      assert.equal(result.tasks.hard.reason, 'phase-drain-unconfirmed', 'Earlier idle cannot timestamp a cancellation that starts at the cutoff')
      assert.equal(result.timings.phases.some((phase) => phase.phase === 'child' && phase.taskID === 'hard'), false)
      assert.equal(progress.state().steps.find((step) => step.taskID === 'hard')?.endedAt, null)
    } finally {
      idle.resolve()
      t.mock.timers.tick(1000)
      await running
    }
  })

  for (const order of ['cleanup callback first', 'peer report first'] as const) {
    it(`bounds a hard-first drain with ${order}`, { timeout: 3000 }, async (t): Promise<void> => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      let now = 0
      t.mock.method(performance, 'now', (): number => now)
      const plan = buildPlan(['hard', 'peer'])
      const wave = [{ ...plan.wave[0], tier: 'hard', agentType: 'hard-child' }, plan.wave[1]]
      const args = { ...plan.args, tasks: wave, models: { hard: 'openai/hard', standard: 'openai/easy' } }
      const interruptStarted = Promise.withResolvers<void>()
      const reportStarted = Promise.withResolvers<void>()
      const idle = Promise.withResolvers<void>()
      const report = Promise.withResolvers<Awaited<ReturnType<ChildSessionApi['session']['context']>>>()
      const api: ChildSessionApi = { session: {
        create: async ({ agent }) => ({ id: agent }),
        prompt: async () => undefined,
        wait: async ({ sessionID }) => { if (sessionID === 'hard-child') await idle.promise },
        interrupt: async () => { interruptStarted.resolve() },
        context: () => { reportStarted.resolve(); return report.promise },
      } }
      const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 0 })
      const { dependencies } = dependenciesFor([])
      const running = runWave({ ...plan, wave, args }, { ...dependencies, runChild: runner.run })
      const checkpoint = (): Promise<undefined> => new Promise((resolve) => setImmediate(resolve, undefined))
      try {
        await reportStarted.promise
        await checkpoint()
        t.mock.timers.tick(1)
        await interruptStarted.promise
        now = 2050
        if (order === 'cleanup callback first') t.mock.timers.tick(1100)
        report.resolve([{ type: 'assistant', content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(DONE.value)}\n\`\`\`` }] }])
        if (order === 'peer report first') {
          await checkpoint()
          t.mock.timers.tick(1100)
        }

        const result = await running
        assert.equal(result.tasks.peer.reason, 'phase-drain-unconfirmed')
        assert.deepEqual(result.tasks.peer.interruptedPhase, {
          phase: 'implement', round: 0, sessionID: 'implementer', operation: 'report',
        })
        assert.equal(result.timings.phases.some((phase) => phase.phase === 'child' && phase.taskID === 'peer'), false)
        assert.equal(result.reason, 'child-cleanup-unconfirmed')
      } finally {
        idle.resolve()
        report.resolve([])
        await running
      }
    })
  }

  for (const order of ['timer first', 'idle first'] as const) {
    it(`uses the same cutoff with ${order} beside a draining shell`, async (t): Promise<void> => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      let now = 0
      t.mock.method(performance, 'now', (): number => now)
      const plan = buildPlan(['shell', 'active', 'creating'])
      const wave = [
        { ...plan.wave[0], checks: ['check'] },
        { ...plan.wave[1], tier: 'hard', agentType: 'running-child' },
        { ...plan.wave[2], tier: 'hard', agentType: 'creating-child' },
      ]
      const args = { ...plan.args, tasks: wave, models: { standard: 'openai/easy', hard: 'openai/hard' } }
      const startedCheck = Promise.withResolvers<void>()
      const finishedCheck = Promise.withResolvers<readonly GateCommandResult[]>()
      const startedCreate = Promise.withResolvers<void>()
      const finishedCreate = Promise.withResolvers<{ id: string }>()
      const startedWait = Promise.withResolvers<void>()
      const idle = Promise.withResolvers<void>()
      const user = new AbortController()
      const progress = progressRecorder()
      const { dependencies, gate } = dependenciesFor([], undefined, user.signal)
      const prompts: string[] = []
      const reports: string[] = []
      const api: ChildSessionApi = { session: {
        create: async ({ agent }) => {
          if (agent !== 'creating-child') return { id: agent }
          startedCreate.resolve()
          return finishedCreate.promise
        },
        prompt: async ({ sessionID }) => { prompts.push(sessionID) },
        wait: async ({ sessionID }) => {
          if (sessionID !== 'running-child') return
          startedWait.resolve()
          await idle.promise
        },
        interrupt: async () => undefined,
        context: async ({ sessionID }) => {
          reports.push(sessionID)
          return [{ type: 'assistant', content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(DONE.value)}\n\`\`\`` }] }]
        },
      } }
      const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(2, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
      const runChecks = (): Promise<readonly GateCommandResult[]> => { startedCheck.resolve(); return finishedCheck.promise }
      const running = runWave({ ...plan, args, wave }, { ...dependencies, runChild: runner.run, runChecks, progress: progress.recorder })
      const checkpoint = (): Promise<undefined> => new Promise((resolve) => setImmediate(resolve, undefined))
      try {
        await Promise.all([startedCheck.promise, startedCreate.promise, startedWait.promise])
        now = 10
        user.abort()
        now = 30
        await checkpoint()
        now = 1011
        if (order === 'idle first') {
          idle.resolve()
          await checkpoint()
        }
        t.mock.timers.tick(1000)
        assert.equal(await Promise.race([running, checkpoint()]), undefined, 'The wave must wait for the started shell')
        now = 1200
        if (order === 'timer first') idle.resolve()
        finishedCheck.resolve(checkResults(0))
        const result = await Promise.race([running, checkpoint()])
        assert.notEqual(result, undefined, 'The wave must stop observing pending creation at the shared cutoff')
        if (result === undefined) return
        assert.equal(result.reason, 'child-cleanup-unconfirmed')
        assert.equal(result.cancelled, true)
        assert.equal(result.tasks.active.reason, 'child-cleanup-unconfirmed')
        assert.deepEqual(result.tasks.active.interruptedPhase, {
          phase: 'implement', round: 0, sessionID: 'running-child', operation: 'wait', trigger: 'cancelled',
        })
        assert.equal(result.tasks.creating.reason, 'phase-drain-unconfirmed')
        assert.deepEqual(result.tasks.creating.interruptedPhase, { phase: 'implement', round: 0, operation: 'create' })
        assert.equal(result.tasks.shell.checks?.[0].commands[0].exitCode, 0)
        assert.equal(result.timings.phases.some((phase) => 'taskID' in phase && phase.taskID === 'active' && phase.phase === 'child'), false)
        assert.equal(result.gate, null)
        assert.equal(gate.inputs.length, 0)
        finishedCreate.resolve({ id: 'late-created' })
        await checkpoint()
        assert.deepEqual(prompts, ['implementer', 'running-child'])
        assert.deepEqual(reports, ['implementer'])
        assert.equal(progress.state().steps.find((step) => step.taskID === 'creating')?.sessionID, null)
      } finally {
        idle.resolve()
        finishedCreate.resolve({ id: 'late-created' })
        finishedCheck.resolve(checkResults(0))
        t.mock.timers.tick(2000)
        await running
      }
    })
  }

  for (const { label, shellUnsafe, interruptRejects } of [
    { label: 'ranks hard cleanup separately from shell admission', shellUnsafe: false, interruptRejects: true },
    { label: 'ranks unsafe shell cleanup over a hard child', shellUnsafe: true, interruptRejects: true },
    { label: 'closes shell admission after the hard deadline before its timer runs', shellUnsafe: false, interruptRejects: false },
  ]) {
    it(label, { timeout: 3000 }, async (t): Promise<void> => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      let now = 0
      t.mock.method(performance, 'now', (): number => now)
      const plan = buildPlan(['shell', 'active', 'queued'])
      const wave = [
        { ...plan.wave[0], checks: ['active-check'] },
        { ...plan.wave[1], tier: 'hard', agentType: 'active-child' },
        { ...plan.wave[2], tier: 'hard', agentType: 'queued-child' },
      ]
      const { dependencies, gate } = dependenciesFor([])
      const waiting = Promise.withResolvers<void>()
      const childIdle = Promise.withResolvers<void>()
      const checkStarted = Promise.withResolvers<AbortController>()
      const checkFinished = Promise.withResolvers<void>()
      const created: string[] = []
      const api: ChildSessionApi = { session: {
        create: async ({ agent }) => { created.push(agent); return { id: agent } },
        prompt: async () => undefined,
        wait: async ({ sessionID }) => {
          if (sessionID !== 'active-child') return
          waiting.resolve()
          await childIdle.promise
        },
        interrupt: async () => { if (interruptRejects) throw new Error('interrupt unavailable') },
        context: async () => [{ type: 'assistant', content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(DONE.value)}\n\`\`\`` }] }],
      } }
      const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 0 })
      const runChecks = async ({ admission }: ChecksInput): Promise<readonly GateCommandResult[]> => {
        assert.ok(admission)
        checkStarted.resolve(admission)
        await checkFinished.promise
        if (!shellUnsafe) return checkResults(0)
        admission.abort()
        return [{ command: 'active-check', exitCode: null, outputTail: '', reason: 'shell-cleanup-unconfirmed' }]
      }
      const args = { ...plan.args, tasks: wave, models: { standard: 'openai/easy', hard: 'openai/hard' } }
      const running = runWave({ ...plan, wave, args }, { ...dependencies, runChild: runner.run, runChecks })
      const checkpoint = (): Promise<undefined> => new Promise((resolve) => setImmediate(resolve, undefined))
      try {
        const [admission] = await Promise.all([checkStarted.promise, waiting.promise])
        await checkpoint()
        t.mock.timers.tick(1)
        await checkpoint()
        if (!interruptRejects) now = 1001
        assert.equal(admission.signal.aborted, true, 'hard failure must close future shell admission immediately')
        if (!interruptRejects) t.mock.timers.tick(1000)
        assert.equal(await Promise.race([running, checkpoint()]), undefined)
        checkFinished.resolve()

        const result = await running
        assert.equal(result.reason, shellUnsafe ? 'shell-cleanup-unconfirmed' : 'child-cleanup-unconfirmed')
        assert.equal(result.cancelled, false)
        assert.deepEqual(result.tasks.active.interruptedPhase, {
          phase: 'implement', round: 0, operation: 'wait', sessionID: 'active-child',
          trigger: 'child-timeout', ...(interruptRejects ? { interruptError: 'interrupt unavailable' } : {}),
        })
        assert.equal(result.tasks.queued.reason, 'admission-closed')
        assert.equal(result.timings.phases.some((phase) =>
          phase.phase === 'child' && phase.taskID === 'active'), false, 'unconfirmed child cleanup must not record a finished execution')
        assert.deepEqual(created.sort(), ['active-child', 'implementer'])
        assert.equal(gate.inputs.length, 0)
      } finally {
        childIdle.resolve()
        checkFinished.resolve()
        await running
      }
    })
  }

  it('drops evidence that settles beyond the cutoff while a started shell is draining', { timeout: 4000 }, async (t): Promise<void> => {
    const repo = repository((cleanup) => t.after(cleanup))
    let now = 0
    t.mock.method(performance, 'now', (): number => now)
    const entered = Promise.withResolvers<void>()
    const blocked = Promise.withResolvers<Stats>()
    const holdPath = join(realpathSync(repo.directory), 'src')
    const originalLstat = fsPromises.lstat
    const lstat = t.mock.method(fsPromises, 'lstat', (path: string): Promise<Stats> => {
      if (path !== holdPath) return originalLstat(path)
      entered.resolve()
      return blocked.promise
    })
    syncBuiltinESMExports()
    t.mock.timers.enable({ apis: ['setTimeout'] })
    t.after(() => {
      t.mock.timers.reset()
      lstat.mock.restore()
      syncBuiltinESMExports()
    })
    const plan = buildPlan(['shell', 'peer'])
    const wave = [{ ...plan.wave[0], checks: ['check'] }, plan.wave[1]]
    const args = { ...plan.args, baseSha: repo.baseSha, tasks: wave }
    const { dependencies, runner, gate } = dependenciesFor([DONE, DONE])
    const admissionClosed = Promise.withResolvers<void>()
    const finishedShell = Promise.withResolvers<readonly GateCommandResult[]>()
    const runChecks = async ({ admission }: ChecksInput): Promise<readonly GateCommandResult[]> => {
      await entered.promise
      admission?.abort()
      admissionClosed.resolve()
      return finishedShell.promise
    }
    const running = runWave({ ...plan, wave, args }, { ...dependencies, directory: repo.directory, runChecks })
    const checkpoint = (): Promise<undefined> => new Promise((resolve) => setImmediate(resolve, undefined))
    try {
      await admissionClosed.promise
      now = 1001
      blocked.reject(new Error('late evidence read failed'))
      await checkpoint()
      t.mock.timers.tick(1001)
      assert.equal(await Promise.race([running, checkpoint()]), undefined)
      now = 2000
      finishedShell.resolve([{ command: 'check', exitCode: null, reason: 'shell-cleanup-unconfirmed', outputTail: 'cleanup pending' }])

      const result = await running
      assert.equal(result.reason, 'shell-cleanup-unconfirmed')
      assert.equal(result.tasks.peer.reason, 'phase-drain-unconfirmed')
      assert.deepEqual(result.tasks.peer.interruptedPhase, { phase: 'review-evidence', round: 0, sessionID: DONE.sessionID })
      assert.deepEqual(result.tasks.peer.report, DONE.value)
      assert.equal(result.timings.phases.some((phase) => phase.phase === 'review-evidence'), false)
      assert.deepEqual(runner.specs.map(({ slotKey }) => slotKey), ['shell:implement:0', 'peer:implement:0'])
      assert.equal(gate.inputs.length, 0)
    } finally {
      finishedShell.resolve([])
      await running
    }
  })

  it('retains evidence completed before the cutoff when settlement crosses it', { timeout: 4000 }, async (t: TestContext): Promise<void> => {
    const repo = repository((cleanup) => t.after(cleanup))
    const directory = realpathSync(repo.directory)
    const plan = buildPlan(['shell', 'evidence'])
    const wave = [{ ...plan.wave[0], checks: ['check'] }, plan.wave[1]]
    const args = { ...plan.args, baseSha: repo.baseSha, tasks: wave }
    const { dependencies, runner, gate } = dependenciesFor([DONE, DONE])
    const lastGitStarted = Promise.withResolvers<void>()
    const crossedCutoff = Promise.withResolvers<void>()
    let now = 0
    let readsAfterLastGit = 0
    let lastGitClosed = false
    t.mock.method(performance, 'now', (): number => {
      if (lastGitClosed && ++readsAfterLastGit === 2) {
        queueMicrotask((): void => { now = 1000; crossedCutoff.resolve() })
      }
      return now
    })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    interface SpawnOptions { readonly cwd: string; readonly args: readonly string[] }
    const processBoundary = ChildProcess.prototype as ChildProcess & { spawn(options: SpawnOptions): number }
    const originalSpawn = processBoundary.spawn
    t.mock.method(processBoundary, 'spawn', function (this: ChildProcess, options: SpawnOptions): number {
      if (options.cwd === directory && options.args[0] === 'git' && options.args.includes('--others')) {
        lastGitStarted.resolve()
        this.once('close', (): void => { now = 999; lastGitClosed = true })
      }
      return originalSpawn.call(this, options)
    })
    const runChecks = async ({ admission }: ChecksInput): Promise<readonly GateCommandResult[]> => {
      assert.ok(admission)
      await lastGitStarted.promise
      admission.abort()
      return [{ command: 'check', exitCode: null, reason: 'shell-cleanup-unconfirmed', outputTail: '' }]
    }
    const running = runWave({ ...plan, wave, args }, { ...dependencies, directory, runChecks })
    const checkpoint = (): Promise<undefined> => new Promise((resolve) => setImmediate(resolve, undefined))
    try {
      await crossedCutoff.promise
      const result = await Promise.race([running, checkpoint()])
      assert.ok(result, 'The collector must settle without the wave cutoff timer')
      assert.equal(result.timings.phases.find((phase) => phase.phase === 'review-evidence')?.outcome, 'success')
      assert.equal(result.tasks.evidence.reason, 'shell-cleanup-unconfirmed', 'Evidence observed before the cutoff must not be reported as unconfirmed')
      assert.equal(result.tasks.evidence.interruptedPhase, undefined)
      assert.deepEqual(runner.specs.map(({ slotKey }) => slotKey), ['shell:implement:0', 'evidence:implement:0'])
      assert.equal(gate.inputs.length, 0)
    } finally {
      now = 1000
      t.mock.timers.tick(1000)
      await running
    }
  })

  for (const { boundary, operation } of [
    { boundary: 'shared cutoff', operation: 'Git process' },
    { boundary: 'shared cutoff before its timer runs', operation: 'Git process' },
    { boundary: 'fail-fast peer rejection', operation: 'Git process' },
    { boundary: 'peer rejection cutoff while a started check drains', operation: 'Git process' },
    { boundary: 'shared cutoff before its timer runs', operation: 'filesystem read' },
  ] as const) {
    it(`does not start another ${operation} after a successful late evidence read at ${boundary}`, { timeout: 4000 }, async (t): Promise<void> => {
      const repo = repository((cleanup) => t.after(cleanup))
      const directory = realpathSync(repo.directory)
      const holdPath = join(directory, 'src')
      const nestedParent = join(holdPath, 'nested')
      const testsFilesystem = operation === 'filesystem read'
      mkdirSync(testsFilesystem ? nestedParent : holdPath, { recursive: true })
      const originalLstat = fsPromises.lstat
      const status = await originalLstat(holdPath)
      const entered = Promise.withResolvers<void>()
      const blocked = Promise.withResolvers<Stats>()
      const filesystemReads: string[] = []
      const lstat = t.mock.method(fsPromises, 'lstat', (path: string): Promise<Stats> => {
        if (path === holdPath || path === nestedParent) filesystemReads.push(path)
        if (path !== holdPath) return originalLstat(path)
        entered.resolve()
        return blocked.promise
      })
      syncBuiltinESMExports()

      interface SpawnOptions { readonly cwd: string; readonly args: readonly string[] }
      const processBoundary = ChildProcess.prototype as ChildProcess & { spawn(options: SpawnOptions): number }
      const originalSpawn = processBoundary.spawn
      const gitCalls: string[][] = []
      const spawn = t.mock.method(processBoundary, 'spawn', function (this: ChildProcess, options: SpawnOptions): number {
        if (options.cwd === directory && options.args[0] === 'git') gitCalls.push([...options.args])
        return originalSpawn.call(this, options)
      })
      let now = 0
      t.mock.method(performance, 'now', (): number => now)
      t.mock.timers.enable({ apis: ['setTimeout'] })
      t.after(() => {
        t.mock.timers.reset()
        spawn.mock.restore()
        lstat.mock.restore()
        syncBuiltinESMExports()
      })
      const hasShell = boundary !== 'fail-fast peer rejection'
      const rejectsPeer = !hasShell || boundary === 'peer rejection cutoff while a started check drains'
      const plan = buildPlan([
        ...(rejectsPeer ? ['closing'] : []),
        ...(hasShell ? ['shell'] : []),
        'evidence',
      ])
      const wave = plan.wave.map((task) => {
        if (task.id === 'shell') return { ...task, checks: ['check'] }
        if (task.id === 'evidence' && testsFilesystem) return { ...task, writes: ['src/nested/evidence.ts'] }
        return task
      })
      const args = { ...plan.args, baseSha: repo.baseSha, tasks: wave }
      const { dependencies } = dependenciesFor([])
      const closingPeer = Promise.withResolvers<ChildRunResult>()
      const finishedShell = Promise.withResolvers<readonly GateCommandResult[]>()
      const shellAdmission = Promise.withResolvers<AbortController | undefined>()
      const peerError = new Error('peer failed during evidence collection')
      const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> =>
        rejectsPeer && spec.slotKey === 'closing:implement:0' ? closingPeer.promise : Promise.resolve(DONE)
      const runChecks = ({ admission }: ChecksInput): typeof finishedShell.promise => {
        shellAdmission.resolve(admission)
        return finishedShell.promise
      }
      const running = runWave({ ...plan, wave, args }, { ...dependencies, directory, runChild, runChecks })
      const outcome = Promise.allSettled([running]).then(([result]) => result)
      const checkpoint = (): Promise<undefined> => new Promise((resolve) => setImmediate(resolve, undefined))
      try {
        await entered.promise
        assert.ok(gitCalls.some((call) => call.includes('--stage')), 'The real collector must reach the tracked-path evidence read')
        const calls = testsFilesystem ? filesystemReads : gitCalls
        const callsAtBoundary = calls.slice()
        const admission = hasShell ? await shellAdmission.promise : undefined
        if (rejectsPeer) closingPeer.reject(peerError)
        if (hasShell) {
          assert.ok(admission, 'The active shell must have a wave admission controller')
          if (rejectsPeer) {
            await checkpoint()
            assert.equal(admission.signal.aborted, true, 'Peer rejection must close admission while the check is active')
          } else admission.abort()
          now = 1000
          if (boundary === 'shared cutoff') t.mock.timers.tick(1000)
          assert.equal(await Promise.race([outcome, checkpoint()]), undefined, 'The active shell must still drain')
        } else {
          const settled = await Promise.race([outcome, checkpoint()])
          assert.equal(settled?.status === 'rejected' && settled.reason, peerError)
        }

        blocked.resolve(status)
        await checkpoint()

        assert.deepEqual(calls, callsAtBoundary, `The successful late read must not start another ${operation}`)
        if (rejectsPeer && hasShell) {
          t.mock.timers.tick(1000)
          assert.equal(await Promise.race([outcome, checkpoint()]), undefined, 'The cutoff must not end the started check')
        }
      } finally {
        blocked.resolve(status)
        closingPeer.resolve(DONE)
        if (hasShell) t.mock.timers.tick(1000)
        finishedShell.resolve(checkResults(0))
        await outcome
      }
      if (rejectsPeer && hasShell) {
        const settled = await outcome
        assert.equal(settled.status === 'rejected' && settled.reason, peerError)
      }
    })
  }

  it('retains a malformed review during an unsafe abort without building a correction', { timeout: 3000 }, async (): Promise<void> => {
    const plan = buildPlan(['shell', 'peer'])
    const wave = [{ ...plan.wave[0], checks: ['check'] }, plan.wave[1]]
    const args = { ...plan.args, tasks: wave }
    const { dependencies, gate } = dependenciesFor([])
    const reviewerStarted = Promise.withResolvers<void>()
    const reviewer = Promise.withResolvers<ChildRunResult>()
    let didBuildAfterClose = false
    const prompts = {
      get implementer(): string {
        didBuildAfterClose ||= closed
        return dependencies.prompts.implementer
      },
      reviewer: dependencies.prompts.reviewer,
    }
    let closed = false
    const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> => {
      if (spec.agent !== 'code-reviewer') return Promise.resolve(DONE)
      reviewerStarted.resolve()
      return reviewer.promise
    }
    const runChecks = async ({ admission }: ChecksInput): Promise<readonly GateCommandResult[]> => {
      await reviewerStarted.promise
      closed = true
      admission?.abort()
      reviewer.resolve({ ok: true, sessionID: 'reviewer', value: { verdict: 'FAIL', findings: null } })
      return [{ command: 'check', exitCode: null, outputTail: '', reason: 'shell-cleanup-unconfirmed' }]
    }

    const result = await runWave({ ...plan, wave, args }, { ...dependencies, prompts, runChild, runChecks })

    assert.equal(result.reason, 'shell-cleanup-unconfirmed')
    assert.equal(didBuildAfterClose, false)
    assert.deepEqual(result.tasks.peer.reviews, [{ verdict: 'FAIL', findings: ['The reviewer returned no valid verdict.'] }])
    assert.equal(result.tasks.peer.state, 'blocked')
    assert.equal(gate.inputs.length, 0)
  })

  it('reports a stalled hard report as a phase drain after safe cancellation', { timeout: 3000 }, async (t): Promise<void> => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0
    t.mock.method(performance, 'now', (): number => now)
    const user = new AbortController()
    const reportStarted = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<Awaited<ReturnType<ChildSessionApi['session']['context']>>>()
    const api: ChildSessionApi = { session: {
      create: async () => ({ id: 'idle-child' }),
      prompt: async () => undefined,
      wait: async () => undefined,
      interrupt: async () => undefined,
      context: (): typeof reply.promise => { reportStarted.resolve(); return reply.promise },
    } }
    const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
    const { dependencies, gate } = dependenciesFor([], undefined, user.signal)
    const plan = buildPlan()
    const args = { ...plan.args, models: { standard: 'openai/hard' } }
    const running = runWave({ ...plan, args }, { ...dependencies, runChild: runner.run })
    const checkpoint = (): Promise<undefined> => new Promise((resolve) => setImmediate(resolve, undefined))
    try {
      await reportStarted.promise
      user.abort()
      now = 1001
      t.mock.timers.tick(1001)

      const result = await Promise.race([running, checkpoint()])
      assert.ok(result, 'the cancelled wave must not continue waiting for the report')
      assert.equal(result.reason, 'cancelled')
      assert.equal(result.tasks.T1.reason, 'phase-drain-unconfirmed')
      assert.deepEqual(result.tasks.T1.interruptedPhase, {
        phase: 'implement', round: 0, operation: 'report', sessionID: 'idle-child',
      })
      assert.equal(result.timings.phases.some((phase) => phase.phase === 'child'), false)
      assert.equal(gate.inputs.length, 0)
    } finally {
      reply.resolve([])
      await running
    }
  })

  for (const operation of ['prompt', 'wait'] as const) {
    it(`identifies a stalled easy ${operation} without reporting hard custody`, { timeout: 3000 }, async (t): Promise<void> => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      let now = 0
      t.mock.method(performance, 'now', (): number => now)
      const user = new AbortController()
      const started = Promise.withResolvers<void>()
      const stalled = Promise.withResolvers<void>()
      const interrupt = Promise.withResolvers<void>()
      const hold = (): Promise<void> => { started.resolve(); return stalled.promise }
      const api: ChildSessionApi = { session: {
        create: async () => ({ id: 'easy-child' }),
        prompt: operation === 'prompt' ? hold : async () => undefined,
        wait: operation === 'wait' ? hold : async () => undefined,
        interrupt: () => interrupt.promise,
        context: async () => [],
      } }
      const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 10 })
      const { dependencies } = dependenciesFor([], undefined, user.signal)
      const plan = buildPlan()
      const args = { ...plan.args, models: { standard: 'openai/easy' } }
      const running = runWave({ ...plan, args }, { ...dependencies, runChild: runner.run })
      try {
        await started.promise
        user.abort()
        now = 1001
        t.mock.timers.tick(1001)

        const result = await running
        assert.deepEqual(result.tasks.T1.interruptedPhase, {
          phase: 'implement', round: 0, operation, sessionID: 'easy-child',
        })
        assert.equal(result.tasks.T1.reason, 'phase-drain-unconfirmed')
        assert.equal(result.reason, 'cancelled')
      } finally {
        stalled.resolve()
        interrupt.resolve()
        await running
      }
    })
  }

  for (const cleanup of ['timely idle', 'interrupt failure', 'deadline expiry'] as const) {
    it(`settles a peer rejection only after active hard cleanup ends with ${cleanup}`, { timeout: 3000 }, async (t): Promise<void> => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      let now = 0
      t.mock.method(performance, 'now', (): number => now)
      const plan = buildPlan(['peer', 'hard'])
      const wave = [plan.wave[0], { ...plan.wave[1], tier: 'hard', agentType: 'hard-child' }]
      const args = { ...plan.args, tasks: wave, models: { hard: 'openai/hard', standard: 'openai/easy' } }
      const peer = Promise.withResolvers<ChildRunResult>()
      const waiting = Promise.withResolvers<void>()
      const idle = Promise.withResolvers<void>()
      const interruptStarted = Promise.withResolvers<void>()
      const interrupt = Promise.withResolvers<void>()
      const api: ChildSessionApi = { session: {
        create: async ({ agent }) => ({ id: agent }),
        prompt: async () => undefined,
        wait: () => { waiting.resolve(); return idle.promise },
        interrupt: () => { interruptStarted.resolve(); return interrupt.promise },
        context: async () => [],
      } }
      const runner = createChildSessionRunner({ api, semaphore: createSlotSemaphore(1, async () => true), hardModel: 'openai/hard', timeoutSeconds: 0 })
      const { dependencies, gate } = dependenciesFor([])
      const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> =>
        spec.agent === 'hard-child' ? runner.run(spec) : peer.promise
      const running = runWave({ ...plan, wave, args }, { ...dependencies, runChild })
      const outcome = Promise.allSettled([running]).then(([result]) => result)
      const checkpoint = (): Promise<undefined> => new Promise((resolve) => setImmediate(resolve, undefined))
      const error = new Error('peer rejected while a hard child was cleaning up')
      try {
        await waiting.promise
        await checkpoint()
        t.mock.timers.tick(1)
        await interruptStarted.promise
        now = 600
        t.mock.timers.tick(600)
        peer.reject(error)
        assert.equal((await Promise.race([outcome, checkpoint()]))?.status, undefined, 'Peer rejection must not hide pending hard cleanup')

        if (cleanup === 'timely idle') idle.resolve()
        if (cleanup === 'interrupt failure') interrupt.reject(new Error('interrupt reply lost'))
        if (cleanup === 'deadline expiry') {
          now = 1000
          t.mock.timers.tick(400)
        }
        const settled = await Promise.race([outcome, checkpoint()])
        assert.ok(settled, 'The wave must settle without extending the original cleanup deadline')
        if (cleanup === 'timely idle') {
          assert.equal(settled.status === 'rejected' ? settled.reason : undefined, error)
        } else {
          assert.equal(settled.status, 'fulfilled')
          assert.equal(settled.value.reason, 'child-cleanup-unconfirmed')
          assert.equal(settled.value.tasks.peer.reason, error.message)
          assert.deepEqual(settled.value.tasks.hard.interruptedPhase, {
            phase: 'implement', round: 0, sessionID: 'hard-child', operation: 'wait', trigger: 'child-timeout',
            ...(cleanup === 'interrupt failure' ? { interruptError: 'interrupt reply lost' } : {}),
          })
        }
        assert.equal(gate.inputs.length, 0)
      } finally {
        idle.resolve()
        interrupt.resolve()
        now = 3000
        t.mock.timers.tick(3000)
        await outcome
      }
    })
  }

  for (const hasShell of [false, true]) {
    it(`rejects without waiting for a stalled peer ${hasShell ? 'after the active shell drains safely' : 'when no shell is active'}`, { timeout: 3000 }, async (): Promise<void> => {
      const plan = buildPlan(hasShell ? ['failed', 'stalled', 'shell'] : ['failed', 'stalled'])
      const wave = plan.wave.map((task) => task.id === 'shell' ? { ...task, checks: ['check'] } : task)
      const { dependencies, gate } = dependenciesFor([])
      const failed = Promise.withResolvers<ChildRunResult>()
      const stalled = Promise.withResolvers<ChildRunResult>()
      const shellStarted = Promise.withResolvers<void>()
      const shellFinished = Promise.withResolvers<readonly GateCommandResult[]>()
      const runChecks = (): typeof shellFinished.promise => { shellStarted.resolve(); return shellFinished.promise }
      const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> => {
        if (spec.slotKey === 'failed:implement:0') return failed.promise
        if (spec.slotKey === 'stalled:implement:0') return stalled.promise
        return Promise.resolve(DONE)
      }
      const running = runWave({ ...plan, wave }, { ...dependencies, runChild, runChecks })
      const outcome = running.then((): string => 'completed unexpectedly', (error: unknown): unknown => error)
      const checkpoint = (): Promise<undefined> => new Promise((resolve) => setImmediate(resolve, undefined))
      const error = new Error('peer unexpectedly rejected')
      try {
        if (hasShell) await shellStarted.promise
        failed.reject(error)
        if (hasShell) {
          assert.equal(await Promise.race([outcome, checkpoint()]), undefined, 'The active shell must finish before rejecting')
          shellFinished.resolve(checkResults(0))
        }

        assert.equal(await Promise.race([outcome, checkpoint()]), error)
        assert.equal(gate.inputs.length, 0)
      } finally {
        stalled.resolve(childFailure('finished for test teardown'))
        shellFinished.resolve(checkResults(0))
        await outcome
      }
    })
  }

  for (const unsafe of [false, true]) {
    it(`preserves a rejected peer ${unsafe ? 'beside unsafe shell cleanup' : 'as an ordinary wave error'}`, async (): Promise<void> => {
      const plan = buildPlan(['shell', 'peer'])
      const wave = [{ ...plan.wave[0], checks: ['check'] }, plan.wave[1]]
      const { dependencies, gate } = dependenciesFor([])
      const peer = Promise.withResolvers<ChildRunResult>()
      const error = new Error('review transport rejected')
      const runChild = (spec: ChildRunSpec): Promise<ChildRunResult> =>
        spec.slotKey === 'peer:implement:0' ? peer.promise : Promise.resolve(DONE)
      const runChecks = async ({ admission }: ChecksInput): Promise<readonly GateCommandResult[]> => {
        peer.reject(error)
        await Promise.resolve()
        if (unsafe) admission?.abort()
        return unsafe ? [{ command: 'check', exitCode: null, outputTail: '', reason: 'shell-cleanup-unconfirmed' }] : checkResults(0)
      }
      const running = runWave({ ...plan, wave }, { ...dependencies, runChild, runChecks })

      if (!unsafe) {
        await assert.rejects(running, { message: error.message })
        return
      }
      const result = await running.catch((failure: unknown) => failure === error ? 'peer rejection escaped' : String(failure))
      assert.equal(typeof result === 'string' ? result : result.reason, 'shell-cleanup-unconfirmed')
      if (typeof result === 'string') throw Error(result)
      assert.match(result.tasks.peer.reason ?? '', /review transport rejected/)
      assert.equal(gate.inputs.length, 0)
    })
  }
}
