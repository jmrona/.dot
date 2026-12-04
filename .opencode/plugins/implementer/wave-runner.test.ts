import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it, type TestContext } from 'node:test'
import type { ChildRunResult, ChildRunSpec } from './child-session.ts'
import type { ChecksInput, GateCommandResult, GateInput, GateResult } from './gate.ts'
import { startWave } from './progress.ts'
import type { ProgressRecorder, WaveProgress } from './progress.ts'
import type { WavePlan } from './wave-plan.ts'
import { runWave, SUBAGENT_PREAMBLE } from './wave-runner.ts'

type WaveKind = Extract<WavePlan, { kind: 'wave' }>

function repository(onCleanup: TestContext['after']): { directory: string; baseSha: string } {
  const directory = mkdtempSync(join(tmpdir(), 'wave-runner-'))
  onCleanup(() => rmSync(directory, { recursive: true, force: true }))
  const git = (...args: string[]): string => execFileSync('git', args, {
    cwd: directory, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
  git('init', '-q', '--template=')
  git('-c', 'user.name=Wave Test', '-c', 'user.email=wave@example.test', 'commit', '-qm', 'Base', '--allow-empty')
  return { directory, baseSha: git('rev-parse', 'HEAD') }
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

  it('stops a task with review-failed after two correction rounds', async () => {
    const { dependencies, gate } = dependenciesFor([DONE, failVerdict('a'), DONE, failVerdict('b'), DONE, failVerdict('c')])
    const result = await runWave(buildPlan(), dependencies)
    assert.equal(result.tasks.T1.state, 'stopped')
    assert.equal(result.tasks.T1.reason, 'review-failed')
    assert.equal(result.tasks.T1.rounds, 2)
    assert.equal(gate.inputs.length, 0)
  })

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
    assert.deepEqual(gate.inputs[0], {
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
})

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

  it('removes the progress once and rethrows when runGate throws', async () => {
    const { dependencies } = dependenciesFor([DONE, PASS])
    const progress = progressRecorder()
    const runGate = async (): Promise<GateResult> => { throw new Error('gate exploded') }
    await assert.rejects(runWave(buildPlan(), { ...dependencies, runGate, progress: progress.recorder }), /gate exploded/)
    assert.equal(progress.removals(), 1)
  })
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
  it('runs the checks after the implementer and before the reviewer', async () => {
    const checks = scriptedChecks([checkResults(0)])
    const { dependencies, runner } = dependenciesFor([DONE, PASS])
    const result = await runWave(planWithChecks(), { ...dependencies, runChecks: checks.runChecks })
    assert.equal(result.tasks.T1.state, 'verified')
    assert.deepEqual(checks.inputs, [{ directory: dependencies.directory, commands: ['node --test tests/T1.test.mjs'], timeoutSeconds: 600 }])
    assert.deepEqual(runner.specs.map(({ agent }) => agent), ['implementer', 'code-reviewer'])
    assert.deepEqual(result.tasks.T1.checks, [{ passed: true, commands: checkResults(0) }])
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
    const checks = scriptedChecks([checkResults(0)])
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
