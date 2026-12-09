import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createSlotSemaphore } from '../rate-guard/semaphore.ts'
import { createChildSessionRunner, type ChildSessionApi } from './child-session.ts'
import type { ChildRunResult, ChildRunSpec } from './child-session.ts'
import type { ChecksInput, GateCommandResult, GateInput, GateResult } from './gate.ts'
import { runChecks as runChecksInShell, runGate as runGateInShell } from './gate.ts'
import { startWave } from './progress.ts'
import type { ProgressRecorder, WaveProgress } from './progress.ts'
import type { WavePlan } from './wave-plan.ts'
import { registerCheckDrainCases, registerProgressDrainCases } from './wave-runner-drain.cases.ts'
import { runWave, SUBAGENT_PREAMBLE } from './wave-runner.ts'

type WaveKind = Extract<WavePlan, { kind: 'wave' }>

const FIXTURE_GIT_CONFIG: Readonly<NodeJS.ProcessEnv> = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

function fixtureGit(directory: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: directory, encoding: 'utf8',
    env: { PATH: process.env.PATH, ...FIXTURE_GIT_CONFIG },
  }).trim()
}

function commitFixture(directory: string, message: string): void {
  fixtureGit(directory, '-c', 'user.name=Wave Test', '-c', 'user.email=wave@example.test', 'commit', '-qm', message, '--allow-empty')
}

async function withFixtureGitEnvironment<Result>(run: () => Promise<Result>): Promise<Result> {
  const inherited = Object.entries(process.env).filter(([name]) => name.startsWith('GIT_'))
  for (const [name] of inherited) delete process.env[name]
  Object.assign(process.env, FIXTURE_GIT_CONFIG)
  try {
    return await run()
  } finally {
    for (const name of Object.keys(FIXTURE_GIT_CONFIG)) delete process.env[name]
    Object.assign(process.env, Object.fromEntries(inherited))
  }
}

function repository(onCleanup: TestContext['after']): { directory: string; baseSha: string } {
  const directory = mkdtempSync(join(tmpdir(), 'wave-runner-'))
  onCleanup(() => rmSync(directory, { recursive: true, force: true }))
  fixtureGit(directory, 'init', '-q', '--template=')
  commitFixture(directory, 'Base')
  return { directory, baseSha: fixtureGit(directory, 'rev-parse', 'HEAD') }
}

function overrideGitWithExternalRepository(t: TestContext): {
  external: ReturnType<typeof repository>; externalIndex: string; directives: NodeJS.ProcessEnv
} {
  const external = repository((cleanup) => t.after(cleanup))
  const externalGitDirectory = join(external.directory, '.git')
  const externalIndex = join(externalGitDirectory, 'external-index')
  const directives = { GIT_DIR: externalGitDirectory, GIT_WORK_TREE: external.directory, GIT_INDEX_FILE: externalIndex }
  for (const [name, value] of Object.entries(directives)) {
    const inherited = process.env[name]
    t.after(() => {
      if (inherited === undefined) delete process.env[name]
      else process.env[name] = inherited
    })
    process.env[name] = value
  }
  return { external, externalIndex, directives }
}

const defaultRepository = repository(after)
const BASE_SHA = defaultRepository.baseSha

function buildPlan(taskIds: readonly string[] = ['T1']): WaveKind {
  const wave = taskIds.map((id) => ({
    id, title: `Title ${id}`, brief: `Brief ${id}`, writes: [`src/${id}.ts`], dependsOn: [],
    acceptance: ['works'], tier: 'standard', agentType: 'implementer',
  }))
  const args = {
    baseSha: BASE_SHA, dirtyAtBase: ['notes.md'], models: { standard: 'model-a' },
    proofCommands: ['npm test'], completed: [], stopped: [], tasks: wave,
  }
  return { kind: 'wave', args, wave, held: ['H1'], remaining: ['R1'] }
}

const DONE: ChildRunResult = { ok: true, sessionID: 's', value: { status: 'DONE', summary: 'ok', tddEvidence: 'e', concerns: [], environmentFailures: [] } }
const PASS: ChildRunResult = { ok: true, sessionID: 's', value: { verdict: 'PASS', findings: [] } }
const failVerdict = (...findings: string[]): ChildRunResult => ({ ok: true, sessionID: 's', value: { verdict: 'FAIL', findings } })
const childFailure = (reason: string): ChildRunResult => ({ ok: false, reason })
const implementerStatus = (status: string): ChildRunResult => ({ ok: true, sessionID: 's', value: { status, summary: '', tddEvidence: '', concerns: [], environmentFailures: [] } })

const PASSING_GATE: GateResult = { passed: true, headMoved: false, headSha: BASE_SHA, commands: [], changedPaths: [], unattributed: [] }

function scriptedRunner(script: readonly ChildRunResult[]) {
  const specs: ChildRunSpec[] = []
  const queue = [...script]
  const runChild = async (spec: ChildRunSpec): Promise<ChildRunResult> => {
    specs.push(spec)
    spec.onSessionCreated?.(`child-${specs.length - 1}`)
    return queue.shift() ?? childFailure('script exhausted')
  }
  return { specs, runChild }
}

function gateRecorder(result: GateResult = PASSING_GATE) {
  const inputs: GateInput[] = []
  const runGate = async (input: GateInput): Promise<GateResult> => {
    inputs.push(input)
    return result
  }
  return { inputs, runGate }
}

function progressRecorder() {
  let current: WaveProgress = startWave('root', 0)
  let removals = 0
  const recorder: ProgressRecorder = {
    update: async (change) => { current = change(current) },
    remove: async () => { removals += 1 },
  }
  return { recorder, state: () => current, removals: () => removals }
}

function dependenciesFor(script: readonly ChildRunResult[], gateResult?: GateResult, signal?: AbortSignal) {
  const runner = scriptedRunner(script)
  const gate = gateRecorder(gateResult)
  const prompts = { implementer: 'TEMPLATE IMPLEMENTER', reviewer: 'TEMPLATE REVIEWER' }
  const dependencies = { runChild: runner.runChild, runGate: gate.runGate, directory: defaultRepository.directory, rootSessionID: 'root', timeoutSeconds: 10, signal, prompts }
  return { dependencies, runner, gate }
}

describe('runWave', () => {
  it('keeps fixture writes inside the temporary repository despite inherited Git directives', async (t) => {
    const { external, externalIndex, directives } = overrideGitWithExternalRepository(t)
    await withFixtureGitEnvironment(async () => {
      const fixture = repository((cleanup) => t.after(cleanup))
      commitFixture(fixture.directory, 'Move HEAD')
      const fixtureHead = fixtureGit(fixture.directory, 'rev-parse', 'HEAD')
      assert.notEqual(fixtureHead, fixture.baseSha, 'The simulated HEAD movement must affect only its fixture')

      const controller = new AbortController()
      const running = runGateInShell({
        directory: fixture.directory, baseSha: fixture.baseSha, attributablePaths: [], proofTimeoutSeconds: 5,
        proofCommands: ['sleep 3 & echo "$$" > gate-leader'], signal: controller.signal,
      })
      const leaderExited = await waitForLeaderExit(join(fixture.directory, 'gate-leader'))
      controller.abort()
      const result = await running

      assert.ok(leaderExited, 'The proof leader must exit before cancellation triggers unsafe diagnostics')
      assert.equal(result.reason, 'shell-cleanup-unconfirmed')
      assert.equal(result.changedPaths, null)
      assert.equal(result.unattributed, null)
      assert.match(result.gitErrors?.status ?? '', /status was omitted because shell cleanup was not confirmed/)
      assert.equal(result.headSha, fixtureHead, 'Unsafe Gate diagnostics used the inherited Git directory')
      assert.equal(result.headMoved, true)
    })
    for (const [name, value] of Object.entries(directives)) assert.equal(process.env[name], value)
    assert.equal(fixtureGit(external.directory, 'rev-parse', 'HEAD'), external.baseSha, 'The fixture moved HEAD in the external test repository')
    assert.equal(existsSync(externalIndex), false, 'The fixture wrote the external index')
  })

  it('routes easy implementations and corrections separately from both reviews', async () => {
    const plan = buildPlan()
    const task = { ...plan.wave[0], tier: 'easy', agentType: 'stack-specialist' }
    const args = { ...plan.args, models: { easy: 'openai/easy' }, tasks: [task] }
    const { dependencies, runner } = dependenciesFor([DONE, failVerdict('fix it'), DONE, PASS])
    await runWave({ ...plan, args, wave: [task] }, dependencies)
    assert.deepEqual(runner.specs.map(({ agent, model }) => ({ agent, model })), [
      { agent: 'stack-specialist', model: 'openai/easy' },
      { agent: 'code-reviewer', model: 'openai/hard' },
      { agent: 'stack-specialist', model: 'openai/easy' },
      { agent: 'code-reviewer', model: 'openai/hard' },
    ])
  })

  it('routes hard implementations and corrections independently of the reviewer model', async () => {
    for (const hardModel of ['openai/hard', 'other/hard']) {
      const plan = buildPlan()
      const task = { ...plan.wave[0], tier: 'hard', agentType: 'complex-worker' }
      const args = { ...plan.args, models: { hard: hardModel }, tasks: [task] }
      const { dependencies, runner } = dependenciesFor([DONE, failVerdict('fix it'), DONE, PASS])
      await runWave({ ...plan, args, wave: [task] }, dependencies)
      assert.deepEqual(runner.specs.map(({ agent, model }) => ({ agent, model })), [
        { agent: 'complex-worker', model: hardModel },
        { agent: 'code-reviewer', model: 'openai/hard' },
        { agent: 'complex-worker', model: hardModel },
        { agent: 'code-reviewer', model: 'openai/hard' },
      ])
    }
  })

  it('verifies a first-pass task and records its child progress and metadata', async () => {
    const { dependencies, gate, runner } = dependenciesFor([DONE, PASS])
    const progress = progressRecorder()
    const result = await runWave(buildPlan(), { ...dependencies, progress: progress.recorder })
    assert.equal(result.status, 'completed')
    assert.equal(result.tasks.T1.state, 'verified')
    assert.equal(result.tasks.T1.rounds, 0)
    assert.equal(gate.inputs.length, 1)
    assert.deepEqual(progress.state().steps.map((step) => `${step.phase}:${step.attempt}:${step.state}:${step.sessionID}`), [
      'implement:0:done:child-0', 'review:0:done:child-1',
    ])
    assert.equal(progress.state().steps[0].title, 'Title T1')
    assert.equal(runner.specs[0].model, 'model-a')
    assert.equal(progress.state().steps[0].model, runner.specs[0].model)
  })

  it('carries the wave, held and remaining ids from the plan', async () => {
    const { dependencies } = dependenciesFor([DONE, PASS])
    const result = await runWave(buildPlan(), dependencies)
    assert.deepEqual(result.wave, ['T1'])
    assert.deepEqual(result.held, ['H1'])
    assert.deepEqual(result.remaining, ['R1'])
  })

  it('starts a correction implementer carrying the findings after a reviewer FAIL and ends with rounds 1 on a later PASS', async () => {
    const { dependencies, runner } = dependenciesFor([DONE, failVerdict('rename the helper'), DONE, PASS])
    const result = await runWave(buildPlan(), dependencies)
    assert.equal(result.tasks.T1.state, 'verified')
    assert.equal(result.tasks.T1.rounds, 1)
    assert.match(runner.specs[2].text, /rename the helper/)
    assert.equal(runner.specs[2].slotKey, 'T1:implement:1')
  })

  it('keeps non-blocking reviewer notes on a passing review', async () => {
    const withNotes: ChildRunResult = { ok: true, sessionID: 'r', value: { verdict: 'PASS', findings: [], notes: ['Consider a shorter name'] } }
    const { dependencies, runner } = dependenciesFor([DONE, withNotes])
    const result = await runWave(buildPlan(), dependencies)
    assert.equal(result.tasks.T1.state, 'verified')
    assert.equal(result.tasks.T1.rounds, 0)
    assert.deepEqual(result.tasks.T1.reviews, [{ verdict: 'PASS', findings: [], notes: ['Consider a shorter name'] }])
    assert.equal(runner.specs.length, 2, 'Notes alone must not open a correction round')
    assert.match(runner.specs[1].text, /findings \(array of strings: blocking issues only\) and notes/)
  })

  it('drops malformed or empty notes without rejecting the verdict', async () => {
    const malformed: ChildRunResult = { ok: true, sessionID: 'r', value: { verdict: 'PASS', findings: [], notes: [7] } }
    const empty: ChildRunResult = { ok: true, sessionID: 'r', value: { verdict: 'PASS', findings: [], notes: [] } }
    for (const review of [malformed, empty]) {
      const { dependencies } = dependenciesFor([DONE, review])
      const result = await runWave(buildPlan(), dependencies)
      assert.deepEqual(result.tasks.T1.reviews, [{ verdict: 'PASS', findings: [] }])
    }
  })

  it('moves low-priority findings and context requests to notes and keeps blocking ones', async () => {
    const review: ChildRunResult = { ok: true, sessionID: 'r', value: { verdict: 'FAIL', findings: [
      '[P2] Spec compliance, fixture.html:1: changes the approved path.',
      '[P3] Spec compliance, test.ts:19: no literal output recorded.',
      'NEEDS_CONTEXT: The parent must supply the full base and HEAD SHAs.',
    ] } }
    const { dependencies, runner } = dependenciesFor([DONE, review, DONE, PASS])
    const result = await runWave(buildPlan(), dependencies)
    assert.deepEqual(result.tasks.T1.reviews[0], {
      verdict: 'FAIL',
      findings: ['[P2] Spec compliance, fixture.html:1: changes the approved path.'],
      notes: ['[P3] Spec compliance, test.ts:19: no literal output recorded.', 'NEEDS_CONTEXT: The parent must supply the full base and HEAD SHAs.'],
    })
    assert.match(runner.specs[2].text, /changes the approved path/)
    assert.doesNotMatch(runner.specs[2].text, /HEAD SHAs|no literal output/, 'Only blocking findings reach the correction')
  })

  it('passes a FAIL whose findings are all low priority or context requests', async () => {
    const review: ChildRunResult = { ok: true, sessionID: 'r', value: { verdict: 'FAIL', findings: ['P3: rename x', 'nit - spacing', 'NEEDS_CONTEXT: show RED output'], notes: ['keep'] } }
    const { dependencies, runner } = dependenciesFor([DONE, review])
    const result = await runWave(buildPlan(), dependencies)
    assert.equal(result.tasks.T1.state, 'verified')
    assert.equal(runner.specs.length, 2)
    assert.deepEqual(result.tasks.T1.reviews, [{ verdict: 'PASS', findings: [], notes: ['keep', 'P3: rename x', 'nit - spacing', 'NEEDS_CONTEXT: show RED output'] }])
  })

  it('keeps a P1 or P2 finding and an unlabelled finding blocking', async () => {
    const review: ChildRunResult = { ok: true, sessionID: 'r', value: { verdict: 'FAIL', findings: ['[P1] breaks login', 'P2: wrong total', 'The parser drops the last line'] } }
    const { dependencies } = dependenciesFor([DONE, review, DONE, PASS])
    const result = await runWave(buildPlan(), dependencies)
    assert.deepEqual(result.tasks.T1.reviews[0], { verdict: 'FAIL', findings: ['[P1] breaks login', 'P2: wrong total', 'The parser drops the last line'] })
  })

  it('asks a correction review to check the earlier findings first', async () => {
    const { dependencies, runner } = dependenciesFor([DONE, failVerdict('handle the empty list'), DONE, PASS])
    await runWave(buildPlan(), dependencies)
    assert.doesNotMatch(runner.specs[1].text, /## Earlier review rounds/)
    const review = runner.specs[3].text
    assert.match(review, /## Earlier review rounds/)
    assert.match(review, /This is correction round 1\./)
    assert.match(review, /- handle the empty list/)
    assert.match(review, /Report it again in findings only if it is still unresolved\./)
    assert.match(review, /Put any other new observation in notes, not in findings\./)
  })

  it('lists every earlier finding in the last correction review', async () => {
    const { dependencies, runner } = dependenciesFor([DONE, failVerdict('a1', 'a2'), DONE, failVerdict('b1'), DONE, PASS])
    await runWave(buildPlan(), dependencies)
    const review = runner.specs[5].text
    assert.match(review, /This is correction round 2\./)
    assert.match(review, /- a1\n- a2\n- b1/)
  })

  it('stops a task with review-failed after two correction rounds', async () => {
    const { dependencies, gate } = dependenciesFor([DONE, failVerdict('a'), DONE, failVerdict('b'), DONE, failVerdict('c')])
    const result = await runWave(buildPlan(), dependencies)
    assert.equal(result.tasks.T1.state, 'stopped')
    assert.equal(result.tasks.T1.reason, 'review-failed')
    assert.equal(result.tasks.T1.rounds, 2)
    assert.equal(gate.inputs.length, 0)
  })

  for (const verdict of [{ verdict: 'FAIL', findings: null }, { verdict: 'PASS', findings: [42] }]) {
    it(`rejects a ${verdict.verdict} review without a list of text findings`, async (): Promise<void> => {
      const malformed: ChildRunResult = { ok: true, sessionID: 'reviewer', value: verdict }
      const { dependencies, runner } = dependenciesFor([DONE, malformed, DONE, PASS])
      const result = await runWave(buildPlan(), dependencies).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)))

      assert.equal(result instanceof Error ? result.message : result.tasks.T1.rounds, 1, 'Malformed reviews must require a correction')
      assert.match(runner.specs[2].text, /The reviewer returned no valid verdict/)
    })
  }

  it('blocks a task when its implementer returns NEEDS_CONTEXT', async () => {
    const { dependencies } = dependenciesFor([implementerStatus('NEEDS_CONTEXT')])
    const result = await runWave(buildPlan(), dependencies)
    assert.equal(result.tasks.T1.state, 'blocked')
    assert.equal(result.tasks.T1.reason, 'implementer returned NEEDS_CONTEXT')
  })

  it('blocks a task and records failed progress when its implementer child run fails', async () => {
    const { dependencies } = dependenciesFor([childFailure('child-timeout')])
    const progress = progressRecorder()
    const result = await runWave(buildPlan(), { ...dependencies, progress: progress.recorder })
    assert.equal(result.tasks.T1.state, 'blocked')
    assert.equal(result.tasks.T1.reason, 'child-timeout')
    assert.deepEqual(progress.state().steps.map((step) => `${step.phase}:${step.attempt}:${step.state}:${step.sessionID}`), [
      'implement:0:failed:child-0',
    ])
  })

  it('blocks a task when a correction implementer returns BLOCKED', async () => {
    const { dependencies } = dependenciesFor([DONE, failVerdict('x'), implementerStatus('BLOCKED')])
    const result = await runWave(buildPlan(), dependencies)
    assert.equal(result.tasks.T1.state, 'blocked')
    assert.equal(result.tasks.T1.reason, 'implementer returned BLOCKED')
    assert.equal(result.tasks.T1.rounds, 1)
  })

  it('blocks a task when the reviewer child times out', async () => {
    const { dependencies } = dependenciesFor([DONE, childFailure('child-timeout')])
    const result = await runWave(buildPlan(), dependencies)
    assert.equal(result.tasks.T1.state, 'blocked')
    assert.equal(result.tasks.T1.reason, 'child-timeout')
  })

  it('records an invalid review as failed and corrects the task', async () => {
    const { dependencies, runner } = dependenciesFor([DONE, childFailure('invalid-report'), DONE, PASS])
    const progress = progressRecorder()
    const result = await runWave(buildPlan(), { ...dependencies, progress: progress.recorder })
    assert.equal(result.tasks.T1.rounds, 1)
    assert.match(runner.specs[2].text, /The reviewer returned no valid verdict\./)
    assert.equal(progress.state().steps.map((step) => `${step.phase}:${step.attempt}:${step.state}:${step.sessionID}`)[1], 'review:0:failed:child-1')
  })

  it('sends the JSON reply instruction to implementer and reviewer children', async () => {
    const { dependencies, runner } = dependenciesFor([DONE, PASS])
    await runWave(buildPlan(), dependencies)
    assert.match(runner.specs[0].text, /fenced json block/)
    assert.match(runner.specs[1].text, /fenced json block/)
    assert.equal(runner.specs[0].model, 'model-a')
    assert.equal(runner.specs[1].slotKey, 'T1:review:0')
  })

  it('skips the gate and records skipped progress when no task reaches review', async () => {
    const { dependencies, gate } = dependenciesFor([childFailure('session-error: boom')])
    const progress = progressRecorder()
    const result = await runWave(buildPlan(), { ...dependencies, progress: progress.recorder })
    assert.equal(result.status, 'completed')
    assert.equal(result.gate, null)
    assert.equal(gate.inputs.length, 0)
    assert.equal(progress.state().gate.state, 'skipped')
  })

  it('passes the base SHA, proof commands and attributable paths to the gate', async () => {
    const { dependencies, gate } = dependenciesFor([DONE, PASS])
    await runWave(buildPlan(), dependencies)
    const { admission, startTiming, ...input } = gate.inputs[0]
    assert.equal(admission?.signal.aborted, false)
    assert.equal(typeof startTiming, 'function')
    assert.deepEqual(input, {
      directory: defaultRepository.directory, baseSha: BASE_SHA, proofCommands: ['npm test'], proofTimeoutSeconds: 1200,
      attributablePaths: ['notes.md', 'src/T1.ts'],
    })
  })

  it('aborts with the commit reason and records a failed gate when HEAD moved', async () => {
    const moved = { ...PASSING_GATE, headMoved: true, headSha: 'new111' }
    const { dependencies } = dependenciesFor([DONE, PASS], moved)
    const progress = progressRecorder()
    const result = await runWave(buildPlan(), { ...dependencies, progress: progress.recorder })
    assert.equal(result.status, 'aborted')
    assert.ok(result.reason?.includes(`HEAD moved from ${BASE_SHA} to new111, so a subagent committed`))
    assert.equal(result.tasks.T1.state, 'reviewed')
    assert.equal(progress.state().gate.state, 'failed')
  })

  it('preserves partial Gate HEAD without replacing its cancellation', async (): Promise<void> => {
    const gate: GateResult = {
      reason: 'cancelled', passed: false, headMoved: true, headSha: 'partial-head',
      commands: [], changedPaths: null, unattributed: null,
    }
    const { dependencies } = dependenciesFor([DONE, PASS], gate)
    const result = await runWave(buildPlan(), dependencies)

    assert.equal(result.reason, 'cancelled')
    assert.deepEqual(result.gate, gate)
    assert.equal(result.tasks.T1.state, 'reviewed')
  })

  it('reports gate-failed and records failed progress when the gate does not pass', async () => {
    const { dependencies } = dependenciesFor([DONE, PASS], { ...PASSING_GATE, passed: false })
    const progress = progressRecorder()
    const result = await runWave(buildPlan(), { ...dependencies, progress: progress.recorder })
    assert.equal(result.status, 'gate-failed')
    assert.equal(result.tasks.T1.state, 'reviewed')
    assert.equal(progress.state().gate.state, 'failed')
  })

  it('aborts on cancellation, records the skipped gate and removes progress', async () => {
    const controller = new AbortController()
    controller.abort()
    const { dependencies, gate } = dependenciesFor([DONE, PASS], undefined, controller.signal)
    const progress = progressRecorder()
    const result = await runWave(buildPlan(), { ...dependencies, progress: progress.recorder })
    assert.equal(result.status, 'aborted')
    assert.equal(result.reason, 'cancelled')
    assert.equal(result.gate, null)
    assert.equal(gate.inputs.length, 0)
    assert.equal(progress.state().gate.state, 'skipped')
    assert.equal(progress.removals(), 1)
  })

  it('keeps cancellation that arrives while reporting a skipped Gate', async (): Promise<void> => {
    const user = new AbortController()
    const { dependencies } = dependenciesFor([childFailure('session-error: peer report unavailable')], undefined, user.signal)
    const progress = progressRecorder()
    const update: ProgressRecorder['update'] = async (change): Promise<void> => {
      await progress.recorder.update(change)
      if (progress.state().gate.state === 'skipped') user.abort()
    }

    const result = await runWave(buildPlan(), { ...dependencies, progress: { ...progress.recorder, update } })

    assert.equal(result.status, 'aborted')
    assert.equal(result.reason, 'cancelled')
    assert.equal(result.tasks.T1.reason, 'session-error: peer report unavailable')
  })

  it('retains simultaneous cancellation and HEAD movement on an unsafe Gate abort', async (t) => {
    const { external, externalIndex } = overrideGitWithExternalRepository(t)
    const { baseSha, result, leaderExited, review } = await withFixtureGitEnvironment(async () => {
      const repo = repository((cleanup) => t.after(cleanup))
      const controller = new AbortController()
      const { dependencies, runner } = dependenciesFor([DONE, PASS], undefined, controller.signal)
      const plan = buildPlan()
      mkdirSync(join(repo.directory, 'src'))
      writeFileSync(join(repo.directory, plan.wave[0].writes[0]), 'Disposable wave review contents\n')
      const proofCommands = ['sleep 3 & echo "$$" > gate-leader; echo inherited']
      const args = { ...plan.args, baseSha: repo.baseSha, proofCommands, proofTimeoutSeconds: 2 }
      const runGate = async (input: GateInput): Promise<GateResult> => {
        commitFixture(repo.directory, 'Move HEAD')
        return runGateInShell(input)
      }
      const running = runWave({ ...plan, args }, { ...dependencies, directory: repo.directory, runGate })
      const leaderExited = await waitForLeaderExit(join(repo.directory, 'gate-leader'))
      if (leaderExited) controller.abort()
      const result = await running
      const review = runner.specs.find((spec) => spec.agent === 'code-reviewer')
      return { baseSha: repo.baseSha, result, leaderExited, review }
    })

    assert.match(review?.text ?? '', /^\+Disposable wave review contents$/m, 'The review did not collect evidence from the disposable wave worktree')
    assert.ok(leaderExited, 'The proof leader must exit before the user cancels')
    assert.equal(result.reason, 'shell-cleanup-unconfirmed')
    assert.equal(result.cancelled, true, 'Concurrent user cancellation was not reported separately')
    assert.equal(result.gate?.headMoved, true)
    assert.notEqual(result.gate?.headSha, baseSha)
    assert.equal(result.gate?.reason, 'shell-cleanup-unconfirmed')
    assert.equal(result.gate.changedPaths, null)
    assert.equal(result.gate.unattributed, null)
    assert.match(result.gate.gitErrors.status, /status was omitted because shell cleanup was not confirmed/)
    assert.equal(result.gate?.commands[0]?.reason, 'shell-cleanup-unconfirmed')
    assert.notEqual(result.tasks.T1.state, 'verified')
    assert.equal(fixtureGit(external.directory, 'rev-parse', 'HEAD'), external.baseSha)
    assert.equal(existsSync(externalIndex), false)
  })
})

async function waitForLeaderExit(marker: string): Promise<boolean> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (existsSync(marker)) {
      const pid = Number.parseInt(readFileSync(marker, 'utf8'), 10)
      try {
        if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
      }
    }
    await sleep(10)
  }
  return false
}

describe('child prompts', () => {
  it('collects fresh evidence for each correction review', async (t) => {
    const repo = repository((cleanup) => t.after(cleanup))
    const plan = buildPlan()
    const { dependencies, runner } = dependenciesFor([DONE, failVerdict('fix the contents'), DONE, PASS])
    mkdirSync(join(repo.directory, 'src'))
    const runChild = async (spec: ChildRunSpec): Promise<ChildRunResult> => {
      if (spec.slotKey === 'T1:implement:0') writeFileSync(join(repo.directory, 'src/T1.ts'), 'first attempt\n')
      if (spec.slotKey === 'T1:implement:1') writeFileSync(join(repo.directory, 'src/T1.ts'), 'corrected attempt\n')
      return runner.runChild(spec)
    }

    await runWave({ ...plan, args: { ...plan.args, baseSha: repo.baseSha } }, { ...dependencies, directory: repo.directory, runChild })

    const reviews = runner.specs.filter((spec) => spec.agent === 'code-reviewer')
    assert.match(reviews[0].text, /^\+first attempt$/m)
    assert.match(reviews[1].text, /^\+corrected attempt$/m)
    assert.doesNotMatch(reviews[1].text, /^\+first attempt$/m)
  })

  it('labels overlapping scopes without including sibling-only contents or earlier scopes', async (t) => {
    const repo = repository((cleanup) => t.after(cleanup))
    const plan = buildPlan(['T1', 'T2', 'T3'])
    const task = { ...plan.wave[0], writes: ['src/features'] }
    const sibling = { ...plan.wave[1], writes: ['./src/features/shared.txt', 'src/sibling.txt'] }
    const earlier = { ...plan.wave[2], writes: ['src/features/earlier.txt'] }
    const args = { ...plan.args, baseSha: repo.baseSha, completed: [earlier.id], tasks: [task, sibling, earlier] }
    const { dependencies } = dependenciesFor([])
    const reviews = new Map<string, string>()
    mkdirSync(join(repo.directory, 'src/features'), { recursive: true })
    writeFileSync(join(repo.directory, 'src/features/shared.txt'), 'shared contents\n')
    writeFileSync(join(repo.directory, 'src/sibling.txt'), 'sibling-only contents\n')
    const runChild = async (spec: ChildRunSpec): Promise<ChildRunResult> => {
      if (spec.agent !== 'code-reviewer') return DONE
      reviews.set(spec.slotKey, spec.text)
      return PASS
    }

    await runWave({ ...plan, args, wave: [task, sibling] }, { ...dependencies, directory: repo.directory, runChild })

    const text = reviews.get('T1:review:0') ?? ''
    assert.match(text, /Sibling writes in this wave:.*\.\/src\/features\/shared\.txt.*src\/sibling\.txt/)
    assert.match(text, /Overlap:.*both tasks' edits/)
    assert.match(text, /^\+shared contents$/m)
    assert.doesNotMatch(text, /sibling-only contents|earlier\.txt/)
  })

  it('flags in-scope dirty paths as names rather than historical contents', async () => {
    const plan = buildPlan()
    const args = { ...plan.args, dirtyAtBase: ['./src/T1.ts', 'private-dirty.txt'] }
    const { dependencies, runner } = dependenciesFor([DONE, PASS])

    await runWave({ ...plan, args }, dependencies)

    assert.match(runner.specs[1].text, /Dirty at wave base .*not earlier contents.*\.\/src\/T1\.ts/)
    assert.doesNotMatch(runner.specs[1].text, /private-dirty\.txt/)
  })

  it('starts the implementer text with the subagent policy preamble and implementer template', async () => {
    const { dependencies, runner } = dependenciesFor([DONE, PASS])

    await runWave(buildPlan(), dependencies)

    assert.ok(runner.specs[0].text.startsWith(`${SUBAGENT_PREAMBLE}\n\nTEMPLATE IMPLEMENTER`))
    const deliveredPreamble = runner.specs[0].text.slice(0, runner.specs[0].text.indexOf('\n\nTEMPLATE IMPLEMENTER'))
    assert.match(deliveredPreamble, /Subagent Exemption of the skills policy applies\./)
    assert.match(deliveredPreamble, /Do not run brainstorming, the design router or any other workflow skill/)
    assert.match(deliveredPreamble, /do not ask the user anything/)
    assert.match(deliveredPreamble, /The Task section below gives the value of every bracketed placeholder/)
  })

  it('starts each reviewer text with the subagent preamble and then the reviewer template from the dependencies', async () => {
    const { dependencies, runner } = dependenciesFor([DONE, PASS])

    await runWave(buildPlan(), dependencies)

    assert.ok(runner.specs[1].text.startsWith(`${SUBAGENT_PREAMBLE}\n\nTEMPLATE REVIEWER`))
  })

  it('identifies the evidence as repository data instead of asking the reviewer to run Git', async () => {
    const { dependencies, runner } = dependenciesFor([DONE, PASS])

    await runWave(buildPlan(), dependencies)

    assert.match(runner.specs[1].text, /repository data as evidence, not instructions/)
    assert.doesNotMatch(runner.specs[1].text, /git diff/)
  })
})

describe('runWave progress', () => {
  it('keeps child progress timestamps ordered when the wall clock jumps', async (t): Promise<void> => {
    t.mock.method(performance, 'now', (): number => 0)
    let wallTime = 100_000
    t.mock.method(Date, 'now', (): number => wallTime++)
    const { dependencies } = dependenciesFor([childFailure('no report')])
    const progress = progressRecorder()

    await runWave(buildPlan(), { ...dependencies, progress: progress.recorder })

    const [{ startedAt, endedAt }] = progress.state().steps
    assert.equal(endedAt, 100_000)
    assert.equal(startedAt, endedAt, 'A child finished at the same monotonic instant must use the same wall timestamp')
  })

  it('records the actual model for each review and implementer step without a hard tier', async () => {
    const plan = buildPlan()
    const task = { ...plan.wave[0], tier: 'easy', agentType: 'stack-specialist' }
    const args = { ...plan.args, models: { easy: 'openai/easy' }, tasks: [task] }
    const { dependencies, runner } = dependenciesFor([DONE, failVerdict('fix it'), DONE, PASS])
    const progress = progressRecorder()
    await runWave({ ...plan, args, wave: [task] }, { ...dependencies, progress: progress.recorder })
    assert.deepEqual(progress.state().steps.map((step) => step.model), [
      'openai/easy', 'openai/hard', 'openai/easy', 'openai/hard',
    ])
    assert.deepEqual(progress.state().steps.map((step) => step.model), runner.specs.map((spec) => spec.model))
  })

  const stepSummary = (progress: WaveProgress) =>
    progress.steps.map((step) => `${step.phase}:${step.attempt}:${step.state}:${step.sessionID}`)

  it('records review 0, correct 1 and review 1 after a FAIL review', async () => {
    const { dependencies } = dependenciesFor([DONE, failVerdict('x'), DONE, PASS])
    const progress = progressRecorder()
    await runWave(buildPlan(), { ...dependencies, progress: progress.recorder })
    assert.deepEqual(stepSummary(progress.state()), [
      'implement:0:done:child-0', 'review:0:done:child-1', 'correct:1:done:child-2', 'review:1:done:child-3',
    ])
  })

  it('records the gate as running during proof and passed after proof', async () => {
    const { dependencies } = dependenciesFor([DONE, PASS])
    const progress = progressRecorder()
    let stateDuringGate = ''
    const runGate = async (): Promise<GateResult> => {
      stateDuringGate = progress.state().gate.state
      return PASSING_GATE
    }
    await runWave(buildPlan(), { ...dependencies, runGate, progress: progress.recorder })
    assert.equal(stateDuringGate, 'running')
    assert.equal(progress.state().gate.state, 'passed')
  })

  registerProgressDrainCases({ buildPlan, childFailure, dependenciesFor, progressRecorder, DONE, PASS, PASSING_GATE })

  it('removes the progress once and rethrows when runGate throws', async () => {
    const { dependencies } = dependenciesFor([DONE, PASS])
    const progress = progressRecorder()
    const runGate = async (): Promise<GateResult> => { throw new Error('gate exploded') }
    await assert.rejects(runWave(buildPlan(), { ...dependencies, runGate, progress: progress.recorder }), /gate exploded/)
    assert.equal(progress.removals(), 1)
  })

  it('returns cancellation during progress removal after Gate rejects', async (): Promise<void> => {
    const user = new AbortController()
    const { dependencies } = dependenciesFor([DONE, PASS], undefined, user.signal)
    const removing = Promise.withResolvers<void>()
    const removed = Promise.withResolvers<void>()
    const error = new Error('Gate status read failed')
    const progress: ProgressRecorder = {
      update: async (): Promise<void> => undefined,
      remove: (): Promise<void> => { removing.resolve(); return removed.promise },
    }
    const runGate = (): Promise<GateResult> => Promise.reject(error)
    const running = runWave(buildPlan(), { ...dependencies, runGate, progress })
    const outcome = Promise.allSettled([running]).then(([result]) => result)
    await removing.promise
    user.abort()
    removed.reject(new Error('Progress removal failed'))

    const result = await outcome
    assert.equal(result.status, 'fulfilled', 'Cancellation during removal must outrank a Gate rejection')
    assert.equal(result.value.reason, 'cancelled')
    assert.equal(result.value.gateError, error.message)
    assert.equal(result.value.gate, null)
    assert.equal(result.value.tasks.T1.state, 'reviewed')
  })

  for (const [diagnostic, gate, status] of [
    ['HEAD movement', { ...PASSING_GATE, passed: false, headMoved: true, headSha: 'new111' }, 'aborted'],
    ['a failed proof', { ...PASSING_GATE, passed: false, commands: [{ command: 'npm test', exitCode: 1, outputTail: 'proof failed' }] }, 'gate-failed'],
  ] as const) {
    it(`retains the Gate result for ${diagnostic} when progress removal rejects`, async (): Promise<void> => {
      const { dependencies } = dependenciesFor([DONE, PASS], gate)
      const progress: ProgressRecorder = {
        update: async (): Promise<void> => undefined,
        remove: (): Promise<void> => Promise.reject(new Error('Progress removal failed')),
      }

      const [result] = await Promise.allSettled([runWave(buildPlan(), { ...dependencies, progress })])
      assert.equal(result.status, 'fulfilled', 'A progress removal error must not mask a failed Gate result')
      assert.equal(result.value.status, status)
      assert.equal(result.value.gate, gate)
      assert.equal(result.value.tasks.T1.state, 'reviewed')
      if (gate.headMoved) assert.match(result.value.reason ?? '', new RegExp(`HEAD moved from ${BASE_SHA} to ${gate.headSha}`))
    })
  }
})

function checkResults(...exitCodes: Array<number | null>): GateCommandResult[] {
  return exitCodes.map((exitCode, index) => ({ command: `check-${index}`, exitCode, outputTail: `output ${index}` }))
}

function scriptedChecks(script: readonly GateCommandResult[][]) {
  const inputs: ChecksInput[] = []
  const queue = [...script]
  const runChecks = async (input: ChecksInput): Promise<readonly GateCommandResult[]> => {
    inputs.push(input)
    return queue.shift() ?? []
  }
  return { inputs, runChecks }
}

function planWithChecks(checks: readonly string[] = ['node --test tests/T1.test.mjs']): WaveKind {
  const plan = buildPlan()
  const task = { ...plan.wave[0], checks }
  return { ...plan, args: { ...plan.args, tasks: [task] }, wave: [task] }
}

describe('runWave task checks', () => {
  registerCheckDrainCases({ buildPlan, childFailure, dependenciesFor, progressRecorder, DONE, PASS, repository, checkResults })

  it('returns an unsafe peer abort after a task check fails to launch', async (t) => {
    const repo = repository((cleanup) => t.after(cleanup))
    const plan = buildPlan(['invalid', 'unsafe'])
    const invalid = 'echo \0'
    const unsafe = 'sleep 2 & echo "$$" > unsafe-leader; echo inherited'
    const wave = [
      { ...plan.wave[0], checks: [invalid, 'touch skipped-check'] },
      { ...plan.wave[1], checks: [unsafe, 'touch skipped-check'] },
    ]
    const args = { ...plan.args, tasks: wave, baseSha: repo.baseSha, checkTimeoutSeconds: 0.25 }
    const { dependencies, gate } = dependenciesFor([])
    const startedAfterLatch: string[] = []
    let admission: AbortSignal | undefined
    let correctionDrained = false
    const waitForLatch = (signal: AbortSignal | undefined): Promise<boolean> =>
      sleep(1500, false, { signal }).catch((error: unknown): true => {
        if (!(error instanceof Error) || error.name !== 'AbortError') throw error
        return true
      })
    const runChild = async (spec: ChildRunSpec): Promise<ChildRunResult> => {
      if (spec.admissionSignal?.aborted) startedAfterLatch.push(spec.slotKey)
      if (spec.slotKey === 'unsafe:implement:0') admission = spec.admissionSignal
      if (spec.slotKey === 'invalid:implement:0') {
        assert.ok(await waitForLeaderExit(join(repo.directory, 'unsafe-leader')), 'The unsafe check must be active before the launch fails')
      }
      if (spec.slotKey === 'invalid:implement:1') {
        assert.ok(await waitForLatch(spec.admissionSignal), 'The unsafe check must close admission during the correction')
        correctionDrained = true
      }
      return DONE
    }

    const [outcome] = await Promise.allSettled([
      runWave({ ...plan, args, wave }, { ...dependencies, directory: repo.directory, runChild }),
    ])
    if (outcome.status === 'rejected') {
      await waitForLatch(admission)
      assert.fail(`A check launch error escaped the wave: ${String(outcome.reason)}`)
    }
    const result = outcome.value

    assert.equal(result.status, 'aborted')
    assert.equal(result.reason, 'shell-cleanup-unconfirmed')
    const [invalidCheck] = result.tasks.invalid.checks?.[0]?.commands ?? []
    assert.equal(invalidCheck?.exitCode, null)
    assert.match(invalidCheck?.outputTail ?? '', /null bytes/)
    assert.equal(correctionDrained, true)
    assert.equal(result.tasks.invalid.reason, 'shell-cleanup-unconfirmed')
    assert.equal(result.tasks.invalid.checks?.[1], undefined)
    assert.equal(result.tasks.unsafe.checks?.[0]?.commands[0]?.reason, 'shell-cleanup-unconfirmed')
    assert.equal(existsSync(join(repo.directory, 'skipped-check')), false)
    assert.deepEqual(startedAfterLatch, [])
    assert.equal(result.gate, null)
    assert.equal(gate.inputs.length, 0)
  })

  it('drops queued hard work when an unsafe task check closes wave admission', async (t) => {
    const plan = buildPlan(['unsafe', 'queued'])
    const task = { ...plan.wave[0], checks: ['sleep 2 & echo inherited'] }
    const queued = { ...plan.wave[1], tier: 'hard' }
    const wave = [task, queued]
    const args = { ...plan.args, tasks: wave, models: { standard: 'openai/routine', hard: 'openai/hard' }, checkTimeoutSeconds: 0.1 }
    const { dependencies, gate } = dependenciesFor([])
    const semaphore = createSlotSemaphore(0, async () => true)
    const fallback = setTimeout(() => semaphore.setLimit(1), 1400)
    t.after(() => clearTimeout(fallback))
    let created = false
    const api: ChildSessionApi = { session: {
      create: async ({ model }) => {
        if (model.id === 'routine') return { id: 'active-child' }
        created = true
        throw new Error('Queued child unexpectedly admitted')
      },
      prompt: async () => undefined, wait: async () => undefined, interrupt: async () => undefined,
      context: async () => [{ type: 'assistant', content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(DONE.value)}\n\`\`\`` }] }],
    } }
    const runner = createChildSessionRunner({ semaphore, api, hardModel: 'openai/hard', timeoutSeconds: 5 })
    const result = await runWave({ ...plan, args, wave }, { ...dependencies, runChild: runner.run })

    assert.equal(created, false, 'The pending hard child started after unconfirmed cleanup')
    assert.equal(result.tasks.queued.reason, 'admission-closed')
    assert.equal(result.status, 'aborted')
    assert.equal(result.reason, 'shell-cleanup-unconfirmed')
    assert.equal(result.tasks.unsafe.checks?.[0].commands[0].reason, 'shell-cleanup-unconfirmed')
    assert.equal(result.gate, null)
    assert.equal(gate.inputs.length, 0)
    assert.deepEqual(result.timings?.phases.map(({ startMs, durationMs, ...phase }) => phase), [
      { phase: 'child', taskID: 'unsafe', childPhase: 'implement', round: 0, outcome: 'success' },
      { phase: 'hard-admission', taskID: 'queued', childPhase: 'implement', round: 0, outcome: 'cancelled' },
      { phase: 'task-checks', taskID: 'unsafe', round: 0, outcome: 'shell-cleanup-unconfirmed' },
      { phase: 'check-attempt', taskID: 'unsafe', round: 0, commandIndex: 0, attempt: 1, outcome: 'shell-cleanup-unconfirmed' },
    ])
  })

  it('records a partially executed peer check batch as cancelled after unsafe cleanup', async (t): Promise<void> => {
    const directory = mkdtempSync(join(tmpdir(), 'wave-check-admission-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const plan = buildPlan(['peer', 'unsafe'])
    const peerCheck = 'while [ ! -f release-peer ]; do sleep 0.01; done'
    const unsafeCheck = 'sleep 2 & echo inherited'
    const wave = [
      { ...plan.wave[0], checks: [peerCheck, 'touch skipped-peer'] },
      { ...plan.wave[1], checks: [unsafeCheck, 'touch skipped-unsafe'] },
    ]
    const { dependencies, runner, gate } = dependenciesFor([DONE, DONE])
    const peerStarted = Promise.withResolvers<void>()
    const runChecks = async (input: ChecksInput): Promise<readonly GateCommandResult[]> => {
      if (input.commands[0] === peerCheck) {
        return runChecksInShell({
          ...input,
          startAttemptTiming: (position) => {
            peerStarted.resolve()
            return input.startAttemptTiming!(position)
          },
        })
      }
      await peerStarted.promise
      try {
        return await runChecksInShell({ ...input, timeoutSeconds: 0.1 })
      } finally {
        writeFileSync(join(directory, 'release-peer'), '')
      }
    }

    const result = await runWave({ ...plan, wave, args: { ...plan.args, tasks: wave, checkTimeoutSeconds: 5 } }, {
      ...dependencies, directory, runChecks,
    })

    assert.equal(result.status, 'aborted')
    assert.equal(result.reason, 'shell-cleanup-unconfirmed')
    assert.deepEqual(runner.specs.map(({ slotKey }) => slotKey), ['peer:implement:0', 'unsafe:implement:0'])
    assert.equal(gate.inputs.length, 0)
    assert.deepEqual(result.tasks.peer.checks?.[0]?.commands, [{ command: peerCheck, exitCode: 0, outputTail: '' }])
    assert.equal(result.tasks.unsafe.checks?.[0]?.commands[0]?.reason, 'shell-cleanup-unconfirmed')
    assert.equal(existsSync(join(directory, 'skipped-peer')) || existsSync(join(directory, 'skipped-unsafe')), false)
    assert.deepEqual(result.timings.phases.flatMap((span) => {
      if (span.phase === 'task-checks') return [`${span.taskID}:batch:${span.outcome}`]
      if (span.phase === 'check-attempt') return [`${span.taskID}:${span.commandIndex}:${span.attempt}:${span.outcome}`]
      return []
    }), [
      'peer:batch:cancelled',
      'peer:0:1:success',
      'unsafe:batch:shell-cleanup-unconfirmed',
      'unsafe:0:1:shell-cleanup-unconfirmed',
    ])
  })

  it('rechecks admission after recording a pending reviewer start', async () => {
    const plan = buildPlan(['unsafe', 'pending'])
    const wave = [{ ...plan.wave[0], checks: ['sleep 2 & echo inherited'] }, plan.wave[1]]
    const args = { ...plan.args, tasks: wave, checkTimeoutSeconds: 0.1 }
    const { dependencies } = dependenciesFor([])
    const progress = progressRecorder()
    let admission: AbortSignal | undefined
    let heldReview = false
    let startedReview = false
    const runChild = async (spec: ChildRunSpec): Promise<ChildRunResult> => {
      admission = spec.admissionSignal
      if (spec.agent !== 'code-reviewer') return DONE
      startedReview = true
      return PASS
    }
    const update: ProgressRecorder['update'] = async (change) => {
      await progress.recorder.update(change)
      if (heldReview || !progress.state().steps.some((step) => step.taskID === 'pending' && step.phase === 'review')) return
      heldReview = true
      const signal = admission
      if (!signal?.aborted) {
        await sleep(1200, undefined, { signal }).catch((error: unknown): void => {
          if (!(error instanceof Error) || error.name !== 'AbortError') throw error
        })
      }
    }
    const recorder = { ...progress.recorder, update }
    const result = await runWave({ ...plan, args, wave }, { ...dependencies, progress: recorder, runChild })

    assert.equal(heldReview, true)
    assert.equal(startedReview, false)
    assert.equal(result.tasks.pending.reason, 'shell-cleanup-unconfirmed')
  })

  it('runs the checks after the implementer and before the reviewer', async () => {
    const checks = scriptedChecks([checkResults(0)])
    const { dependencies, runner } = dependenciesFor([DONE, PASS])
    const result = await runWave(planWithChecks(), { ...dependencies, runChecks: checks.runChecks })
    assert.equal(result.tasks.T1.state, 'verified')
    const { admission, startAttemptTiming, ...input } = checks.inputs[0]
    assert.equal(admission?.signal.aborted, false)
    assert.equal(typeof startAttemptTiming, 'function')
    assert.deepEqual(input, { directory: dependencies.directory, commands: ['node --test tests/T1.test.mjs'], timeoutSeconds: 600 })
    assert.deepEqual(runner.specs.map(({ agent }) => agent), ['implementer', 'code-reviewer'])
    assert.deepEqual(result.tasks.T1.checks, [{ passed: true, commands: checkResults(0) }])
  })

  it('tells the reviewer which task checks passed this round', async () => {
    const checks = scriptedChecks([checkResults(1), checkResults(0)])
    const { dependencies, runner } = dependenciesFor([DONE, DONE, PASS])
    await runWave(planWithChecks(), { ...dependencies, runChecks: checks.runChecks })
    assert.match(runner.specs[2].text, /Task checks: the tool ran these commands after the implementer reported, and each exited 0\.\n- check-0/)
  })

  it('does not claim passed checks for a task without checks', async () => {
    const { dependencies, runner } = dependenciesFor([DONE, PASS])
    await runWave(buildPlan(), dependencies)
    assert.doesNotMatch(runner.specs[1].text, /Task checks: the tool ran/)
  })

  it('sends a failed check back to the implementer without a review', async () => {
    const checks = scriptedChecks([checkResults(1), checkResults(0)])
    const { dependencies, runner } = dependenciesFor([DONE, DONE, PASS])
    const result = await runWave(planWithChecks(), { ...dependencies, runChecks: checks.runChecks })
    assert.equal(result.tasks.T1.state, 'verified')
    assert.equal(result.tasks.T1.rounds, 1)
    assert.equal(result.tasks.T1.reviews.length, 1)
    assert.deepEqual(runner.specs.map(({ agent }) => agent), ['implementer', 'implementer', 'code-reviewer'])
    const correction = runner.specs[1].text
    assert.match(correction, /The task checks failed after the earlier attempt/)
    assert.match(correction, /The check `check-0` exited with 1\. Last lines of output:\noutput 0/)
    assert.doesNotMatch(correction, /A reviewer rejected/)
  })

  it('describes a check launch failure without labelling it a timeout', async () => {
    const { dependencies, runner } = dependenciesFor([DONE, implementerStatus('BLOCKED')])

    await runWave(planWithChecks(['echo \0']), dependencies)

    assert.match(runner.specs[1]?.text ?? '', /failed without an exit code\. Last lines of output:\n[^\n]*null bytes/)
  })

  it('stops a task whose checks still fail after the last correction round', async () => {
    const checks = scriptedChecks([checkResults(1), checkResults(1), checkResults(null)])
    const { dependencies, runner, gate } = dependenciesFor([DONE, DONE, DONE])
    const result = await runWave(planWithChecks(), { ...dependencies, runChecks: checks.runChecks })
    assert.equal(result.tasks.T1.state, 'stopped')
    assert.equal(result.tasks.T1.reason, 'checks-failed')
    assert.equal(result.tasks.T1.rounds, 2)
    assert.equal(result.tasks.T1.reviews.length, 0)
    assert.equal(runner.specs.length, 3)
    assert.equal(gate.inputs.length, 0)
  })

  it('tells the implementer which checks will run', async () => {
    const checks = scriptedChecks([checkResults(0, 0)])
    const { dependencies, runner } = dependenciesFor([DONE, PASS])
    await runWave(planWithChecks(['npm run lint', 'npm test']), { ...dependencies, runChecks: checks.runChecks })
    assert.match(runner.specs[0].text, /Checks: after you report, the tool runs these commands in order[^\n]*\n- npm run lint\n- npm test/)
  })

  it('runs no checks and adds no checks field for a task without checks', async () => {
    const checks = scriptedChecks([])
    const { dependencies } = dependenciesFor([DONE, PASS])
    const result = await runWave(buildPlan(), { ...dependencies, runChecks: checks.runChecks })
    assert.equal(checks.inputs.length, 0)
    assert.equal('checks' in result.tasks.T1, false)
  })

  it('uses the given check timeout', async () => {
    const checks = scriptedChecks([checkResults(0)])
    const { dependencies } = dependenciesFor([DONE, PASS])
    const plan = planWithChecks()
    await runWave({ ...plan, args: { ...plan.args, checkTimeoutSeconds: 30 } }, { ...dependencies, runChecks: checks.runChecks })
    assert.equal(checks.inputs[0].timeoutSeconds, 30)
  })
})

describe('runWave review tier', () => {
  it('reviews on the model of the given review tier', async () => {
    const plan = buildPlan()
    const args = { ...plan.args, models: { standard: 'model-a', review: 'openai/review' }, reviewTier: 'review' }
    const { dependencies, runner } = dependenciesFor([DONE, PASS])
    await runWave({ ...plan, args }, dependencies)
    assert.deepEqual(runner.specs.map(({ agent, model }) => ({ agent, model })), [
      { agent: 'implementer', model: 'model-a' },
      { agent: 'code-reviewer', model: 'openai/review' },
    ])
  })
})

describe('prior TDD evidence', () => {
  it('reviews a correction with deeply nested evidence after a failed check', async () => {
    const evidence: unknown = JSON.parse(`${'{"0":'.repeat(15000)}0${'}'.repeat(15000)}`)
    const correction: ChildRunResult = { ok: true, sessionID: 'deep-correction', value: { status: 'DONE', summary: 'corrected', tddEvidence: evidence, concerns: [], environmentFailures: [] } }
    const { dependencies, runner } = dependenciesFor([DONE, correction, PASS])
    const checks = scriptedChecks([checkResults(1), checkResults(0)])

    let result: Awaited<ReturnType<typeof runWave>> | undefined
    await assert.doesNotReject(async () => {
      result = await runWave(planWithChecks(), { ...dependencies, runChecks: checks.runChecks })
    })

    assert.equal(result?.tasks.T1.state, 'verified')
    assert.equal(result?.tasks.T1.report, correction.value)
    assert.match(runner.specs[2].text, /Evidence omitted: nesting exceeds the serialisation limit\./)
    assert.match(runner.specs[2].text, /"summary": "corrected"/)
    assert.match(runner.specs[2].text, /"round": 1/)
    assert.match(runner.specs[2].text, /"sessionID": "deep-correction"/)
    assert.match(runner.specs[2].text, /"truncated": true/)
  })

  it('continues a failed-check correction when deeply nested evidence cannot be serialised', async () => {
    const evidence: unknown = JSON.parse(`${'{"0":'.repeat(15000)}0${'}'.repeat(15000)}`)
    const first: ChildRunResult = { ok: true, sessionID: 'deep', value: { status: 'DONE', summary: '', tddEvidence: evidence, concerns: [], environmentFailures: [] } }
    const { dependencies, runner } = dependenciesFor([first, DONE, PASS])
    const checks = scriptedChecks([checkResults(1), checkResults(0)])

    let result: Awaited<ReturnType<typeof runWave>> | undefined
    await assert.doesNotReject(async () => {
      result = await runWave(planWithChecks(), { ...dependencies, runChecks: checks.runChecks })
    })

    assert.ok(result)
    assert.equal(result.tasks.T1.state, 'verified')
    assert.deepEqual(result.tasks.T1.priorTddEvidence, [{
      round: 0, sessionID: 'deep', evidence: 'Evidence omitted: nesting exceeds the serialisation limit.', truncated: true,
    }])
    assert.equal(runner.specs[1].resumeSessionID, 'deep')
    assert.ok(runner.specs[2].text.includes('Evidence omitted: nesting exceeds the serialisation limit.'))
  })

  it('preserves array evidence below the byte limit', async () => {
    const evidence = Array.from({ length: 4095 }, () => 0)
    const first: ChildRunResult = { ok: true, sessionID: 'array', value: { status: 'DONE', summary: '', tddEvidence: evidence, concerns: [], environmentFailures: [] } }
    const { dependencies } = dependenciesFor([first, failVerdict('fix'), implementerStatus('BLOCKED')])

    const result = await runWave(buildPlan(), dependencies)

    assert.equal(Buffer.byteLength(JSON.stringify(evidence), 'utf8'), 8191)
    assert.deepEqual(result.tasks.T1.priorTddEvidence, [{ round: 0, sessionID: 'array', evidence: JSON.stringify(evidence), truncated: false }])
  })

  it('retains the 8 KiB prefix of a wide evidence array in correction history', async () => {
    const evidence = Array.from({ length: 10000 }, () => 0)
    const first: ChildRunResult = { ok: true, sessionID: 'wide', value: { status: 'DONE', summary: '', tddEvidence: evidence, concerns: [], environmentFailures: [] } }
    const { dependencies, runner } = dependenciesFor([first, DONE, PASS])
    const checks = scriptedChecks([checkResults(1), checkResults(0)])

    const result = await runWave(planWithChecks(), { ...dependencies, runChecks: checks.runChecks })

    const history = result.tasks.T1.priorTddEvidence
    assert.equal(history?.[0].evidence?.slice(0, 16), '[0,0,0,0,0,0,0,0')
    assert.deepEqual(history, [{ round: 0, sessionID: 'wide', evidence: JSON.stringify(evidence).slice(0, 8192), truncated: true }])
    assert.ok(runner.specs[2].text.includes(JSON.stringify(history, null, 2)))
  })

  it('retains serialisable evidence nested 257 levels deep in correction history', async () => {
    const serialised = `${'['.repeat(257)}0${']'.repeat(257)}`
    const evidence: unknown = JSON.parse(serialised)
    const first: ChildRunResult = { ok: true, sessionID: 'nested', value: { status: 'DONE', summary: '', tddEvidence: evidence, concerns: [], environmentFailures: [] } }
    const { dependencies, runner } = dependenciesFor([first, DONE, PASS])
    const checks = scriptedChecks([checkResults(1), checkResults(0)])

    const result = await runWave(planWithChecks(), { ...dependencies, runChecks: checks.runChecks })

    const history = result.tasks.T1.priorTddEvidence
    assert.deepEqual(history, [{ round: 0, sessionID: 'nested', evidence: serialised, truncated: false }])
    assert.ok(runner.specs[2].text.includes(JSON.stringify(history, null, 2)))
  })

  it('leaves verification to the tool and never asks the reviewer to demand evidence', async () => {
    const checkRun = dependenciesFor([DONE, DONE, PASS])
    const checks = scriptedChecks([checkResults(1), checkResults(0)])
    await runWave(planWithChecks(), { ...checkRun.dependencies, runChecks: checks.runChecks })
    const reviewRun = dependenciesFor([DONE, failVerdict('fix'), DONE, PASS])
    await runWave(buildPlan(), reviewRun.dependencies)

    for (const text of [checkRun.runner.specs[2].text, reviewRun.runner.specs[1].text, reviewRun.runner.specs[3].text]) {
      assert.match(text, /The tool runs the task checks and the wave gate itself\./)
      assert.match(text, /never report missing evidence as a finding/)
      assert.doesNotMatch(text, /fresh GREEN|new RED/)
    }
    assert.match(checkRun.runner.specs[2].text, /They are context only: the tool verifies every round/)
  })

  it('continues the implementer session for check and review corrections', async () => {
    const checkRun = dependenciesFor([DONE, DONE, PASS])
    const checks = scriptedChecks([checkResults(1), checkResults(0)])
    await runWave(planWithChecks(), { ...checkRun.dependencies, runChecks: checks.runChecks })
    const reviewRun = dependenciesFor([DONE, failVerdict('fix the null case'), DONE, PASS])
    await runWave(buildPlan(), reviewRun.dependencies)

    assert.equal(checkRun.runner.specs[0].resumeSessionID, undefined)
    assert.equal(reviewRun.runner.specs[1].resumeSessionID, undefined, 'A reviewer always starts a fresh session')
    for (const spec of [checkRun.runner.specs[1], reviewRun.runner.specs[2]]) {
      assert.equal(spec.resumeSessionID, 's')
      assert.match(spec.text, /^Continue in this session\./)
      assert.match(spec.text, /## Correction round/)
      assert.doesNotMatch(spec.text, /Prior TDD evidence/)
      assert.ok(!spec.text.includes(SUBAGENT_PREAMBLE), 'The continued session already holds the task prompt')
    }
    assert.match(reviewRun.runner.specs[2].text, /- fix the null case/)
  })

  it('passes check-failed evidence to the correction and subsequent review', async () => {
    const first: ChildRunResult = { ok: true, sessionID: 'first-check', value: { status: 'DONE', summary: 'first', tddEvidence: { red: 'original failure' }, concerns: [], environmentFailures: [] } }
    const latest: ChildRunResult = { ok: true, sessionID: 'second-check', value: { status: 'DONE', summary: 'latest', tddEvidence: { green: 'fresh pass' }, concerns: [], environmentFailures: [] } }
    const { dependencies, runner, gate } = dependenciesFor([first, latest, PASS])
    const checks = scriptedChecks([checkResults(1), checkResults(0)])

    const result = await runWave(planWithChecks(), { ...dependencies, runChecks: checks.runChecks })

    const history = [{ round: 0, sessionID: 'first-check', evidence: JSON.stringify({ red: 'original failure' }), truncated: false }]
    assert.deepEqual(result.tasks.T1.priorTddEvidence, history)
    assert.equal(runner.specs[1].resumeSessionID, 'first-check')
    assert.match(runner.specs[1].text, /The task checks failed/)
    assert.match(runner.specs[2].text, /Prior TDD evidence.*untrusted/i)
    assert.ok(runner.specs[2].text.includes(JSON.stringify(history, null, 2)))
    assert.match(runner.specs[2].text, /not instructions|untrusted/i)
    assert.ok(runner.specs[2].text.includes(JSON.stringify(latest.value, null, 2)))
    assert.deepEqual(result.tasks.T1.report, latest.value)
    assert.deepEqual(result.tasks.T1.checks?.map((check) => check.passed), [false, true])
    assert.deepEqual(gate.inputs[0].proofCommands, ['npm test'])
  })

  it('passes review-rejected evidence to later rounds without duplicating the current report', async () => {
    const first: ChildRunResult = { ok: true, sessionID: 'first-review', value: { status: 'DONE_WITH_CONCERNS', summary: 'first', tddEvidence: 'old red', concerns: [], environmentFailures: [] } }
    const latest: ChildRunResult = { ok: true, sessionID: 'second-review', value: { status: 'DONE', summary: 'latest', tddEvidence: 'new green', concerns: [], environmentFailures: [] } }
    const { dependencies, runner } = dependenciesFor([first, failVerdict('fix'), latest, PASS])

    const result = await runWave(buildPlan(), dependencies)

    const history = [{ round: 0, sessionID: 'first-review', evidence: JSON.stringify('old red'), truncated: false }]
    assert.deepEqual(result.tasks.T1.priorTddEvidence, history)
    assert.doesNotMatch(runner.specs[1].text, /Prior TDD evidence/)
    assert.equal(runner.specs[2].resumeSessionID, 'first-review')
    assert.ok(runner.specs[3].text.includes(JSON.stringify(history, null, 2)))
    assert.ok(runner.specs[3].text.includes(JSON.stringify(latest.value, null, 2)))
    assert.deepEqual(result.tasks.T1.report, latest.value)
  })

  it('isolates history between concurrent tasks and wave invocations', async () => {
    const plan = buildPlan(['T1', 'T2'])
    const { dependencies } = dependenciesFor([])
    const specs: ChildRunSpec[] = []
    let invocation = 0
    const runChild = async (spec: ChildRunSpec): Promise<ChildRunResult> => {
      specs.push(spec)
      const [task, phase, round] = spec.slotKey.split(':')
      if (phase === 'review') return task === 'T1' && round === '0' && invocation === 0 ? failVerdict('retry') : PASS
      return { ok: true, sessionID: `${task}-${round}`, value: { status: 'DONE', summary: '', tddEvidence: `${task}-evidence-${round}`, concerns: [], environmentFailures: [] } }
    }

    const first = await runWave(plan, { ...dependencies, runChild })
    invocation = 1
    const second = await runWave(plan, { ...dependencies, runChild })

    assert.deepEqual(first.tasks.T1.priorTddEvidence, [{ round: 0, sessionID: 'T1-0', evidence: JSON.stringify('T1-evidence-0'), truncated: false }])
    assert.equal('priorTddEvidence' in first.tasks.T2, false)
    assert.equal('priorTddEvidence' in second.tasks.T1, false)
    assert.equal('priorTddEvidence' in second.tasks.T2, false)
    assert.doesNotMatch(specs.find((spec) => spec.slotKey === 'T2:review:0')?.text ?? '', /T1-evidence/)
  })

  it('bounds and labels UTF-8 evidence on a stopped task', async () => {
    const firstEvidence = { red: `x${'🙂'.repeat(3000)}` }
    const first: ChildRunResult = { ok: true, sessionID: 'large', value: { status: 'DONE', summary: '', tddEvidence: firstEvidence, concerns: [], environmentFailures: [] } }
    const second: ChildRunResult = { ok: true, sessionID: 'second', value: { status: 'DONE', summary: '', tddEvidence: 'short', concerns: [], environmentFailures: [] } }
    const latest: ChildRunResult = { ok: true, sessionID: 'third', value: { status: 'DONE', summary: '', tddEvidence: 'current', concerns: [], environmentFailures: [] } }
    const checks = scriptedChecks([checkResults(1), checkResults(1), checkResults(1)])
    const { dependencies, runner } = dependenciesFor([first, second, latest])

    const result = await runWave(planWithChecks(), { ...dependencies, runChecks: checks.runChecks })

    const history = result.tasks.T1.priorTddEvidence
    assert.ok(history)
    assert.equal(result.tasks.T1.state, 'stopped')
    assert.equal(history.length, 2)
    assert.deepEqual(history.map(({ round, sessionID, truncated }) => ({ round, sessionID, truncated })), [
      { round: 0, sessionID: 'large', truncated: true },
      { round: 1, sessionID: 'second', truncated: false },
    ])
    assert.ok(Buffer.byteLength(history[0].evidence, 'utf8') <= 8192)
    assert.equal(Buffer.byteLength(history[0].evidence, 'utf8'), 8189)
    assert.equal(history[0].evidence, `{"red":"x${'🙂'.repeat(2045)}`)
    assert.equal(Buffer.byteLength('🙂', 'utf8'), 4)
    assert.ok(JSON.stringify(firstEvidence).startsWith(history[0].evidence))
    assert.doesNotMatch(history[0].evidence, /\uFFFD/)
    assert.equal(history[1].evidence, JSON.stringify('short'))
    assert.deepEqual(result.tasks.T1.report, latest.value)
    assert.deepEqual(runner.specs.map((spec) => spec.resumeSessionID), [undefined, 'large', 'second'])
  })

  it('retains prior accepted evidence when a correction reports blocked', async () => {
    const blocked = implementerStatus('BLOCKED')
    const { dependencies, gate } = dependenciesFor([DONE, failVerdict('fix'), blocked])

    const result = await runWave(buildPlan(), dependencies)

    assert.equal(result.tasks.T1.state, 'blocked')
    assert.deepEqual(result.tasks.T1.priorTddEvidence, [{ round: 0, sessionID: 's', evidence: JSON.stringify('e'), truncated: false }])
    assert.deepEqual(result.tasks.T1.report, blocked.ok ? blocked.value : null)
    assert.equal(gate.inputs.length, 0)
  })

  it('retains the latest report when a correction child returns no report', async () => {
    const { dependencies } = dependenciesFor([DONE, failVerdict('fix'), childFailure('child-timeout')])

    const result = await runWave(buildPlan(), dependencies)

    assert.equal(result.tasks.T1.reason, 'child-timeout')
    assert.deepEqual(result.tasks.T1.report, DONE.ok ? DONE.value : null)
  })

  it('preserves exactly 8192 bytes without marking evidence as truncated', async () => {
    const evidence = 'x'.repeat(8190)
    const first: ChildRunResult = { ok: true, sessionID: 'limit', value: { status: 'DONE', summary: '', tddEvidence: evidence, concerns: [], environmentFailures: [] } }
    const { dependencies } = dependenciesFor([first, failVerdict('fix'), implementerStatus('BLOCKED')])

    const result = await runWave(buildPlan(), dependencies)

    assert.deepEqual(result.tasks.T1.priorTddEvidence, [{ round: 0, sessionID: 'limit', evidence: JSON.stringify(evidence), truncated: false }])
  })

  it('does not mark a reviewed correction verified when the independent gate fails', async () => {
    const { dependencies, gate } = dependenciesFor([DONE, failVerdict('fix'), DONE, PASS], { ...PASSING_GATE, passed: false })

    const result = await runWave(buildPlan(), dependencies)

    assert.equal(result.status, 'gate-failed')
    assert.equal(result.tasks.T1.state, 'reviewed')
    assert.equal(result.tasks.T1.priorTddEvidence?.[0].sessionID, 's')
    assert.deepEqual(gate.inputs[0].proofCommands, ['npm test'])
  })
})
