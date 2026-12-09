import assert from 'node:assert/strict'
import { test } from 'node:test'

import { assessWaveSafety } from './safety.ts'
import type { TaskOutcome } from './wave-runner.ts'

type Phase = NonNullable<TaskOutcome['interruptedPhase']>

const reviewed: TaskOutcome = { state: 'verified', rounds: 1, reviews: [{ verdict: 'PASS', findings: [] }], report: { status: 'DONE' } }

function blocked(reason: string, interruptedPhase?: Phase): TaskOutcome {
  const outcome: TaskOutcome = { state: 'blocked', rounds: 1, reviews: [], report: null, reason }
  return interruptedPhase === undefined ? outcome : { ...outcome, interruptedPhase }
}

const passedGate = { passed: true, headMoved: false, headSha: 'base', commands: [], changedPaths: [], unattributed: [] }

function assess(tasks: Record<string, TaskOutcome>, extra: { status?: 'completed' | 'gate-failed' | 'aborted'; reason?: string; gate?: unknown } = {}) {
  const { status = 'completed', reason, gate = null } = extra
  return assessWaveSafety({ status, tasks, gate: gate as never, ...(reason === undefined ? {} : { reason }) })
}

test('a clean completed wave is safe and has no user action', () => {
  const safety = assess({ a: reviewed }, { gate: passedGate })
  assert.deepEqual(safety, { safeToContinue: true, safetyIssues: [] })
})

test('a stopped task or a reviewer verdict does not make the wave unsafe', () => {
  const stopped: TaskOutcome = { state: 'stopped', rounds: 2, reviews: [], report: null, reason: 'review-failed' }
  assert.equal(assess({ a: stopped, b: blocked('implementer reported BLOCKED') }).safeToContinue, true)
})

test('unconfirmed shell cleanup is unsafe and asks to check running commands', () => {
  const safety = assess({ a: reviewed }, { status: 'aborted', reason: 'shell-cleanup-unconfirmed' })
  assert.equal(safety.safeToContinue, false)
  assert.deepEqual(safety.safetyIssues.map((issue) => issue.kind), ['shell-may-run'])
  assert.match(safety.userAction ?? '', /no command started by this wave is still running/)
  assert.match(safety.userAction ?? '', /do not start another wave, gate, test run or commit/)
})

test('a child with unconfirmed cleanup is unsafe and names its session', () => {
  const task = blocked('child-cleanup-unconfirmed', { phase: 'implement', round: 1, sessionID: 'ses_child', operation: 'wait' })
  const safety = assess({ a: task }, { status: 'aborted', reason: 'child-cleanup-unconfirmed' })
  assert.equal(safety.safeToContinue, false)
  assert.deepEqual(safety.safetyIssues, [{
    kind: 'child-may-write', taskID: 'a', sessionID: 'ses_child',
    detail: 'Task a ended with child-cleanup-unconfirmed (phase implement, round 1, operation wait), so its child session may still edit files.',
  }])
  assert.match(safety.userAction ?? '', /\(ses_child\)/)
})

test('a wave-level child cleanup failure without a flagged task is still unsafe', () => {
  const safety = assess({ a: reviewed }, { status: 'aborted', reason: 'child-cleanup-unconfirmed' })
  assert.deepEqual(safety.safetyIssues.map((issue) => issue.kind), ['child-may-write'])
})

test('an interrupted implement or correct phase may still write during prompt, wait or an unknown operation', () => {
  for (const phase of ['implement', 'correct'] as const) {
    for (const operation of ['prompt', 'wait', undefined] as const) {
      const interrupted: Phase = operation === undefined ? { phase, round: 1 } : { phase, round: 1, operation }
      assert.equal(assess({ a: blocked('phase-drain-unconfirmed', interrupted) }).safeToContinue, false, `${phase}/${operation}`)
    }
  }
})

test('an interrupted phase that cannot write is safe', () => {
  const safePhases: Phase[] = [
    { phase: 'implement', round: 1, operation: 'admission' },
    { phase: 'implement', round: 1, operation: 'create' },
    { phase: 'correct', round: 2, operation: 'report' },
    { phase: 'review', round: 1, operation: 'wait' },
    { phase: 'review-evidence', round: 1 },
  ]
  for (const phase of safePhases) {
    assert.equal(assess({ a: blocked('phase-drain-unconfirmed', phase) }).safeToContinue, true, JSON.stringify(phase))
  }
})

test('an interrupted phase without details counts as a possible writer', () => {
  assert.equal(assess({ a: blocked('phase-drain-unconfirmed') }).safeToContinue, false)
})

test('a terminal child timeout, cancellation or session error counts as a possible writer even in a completed wave', () => {
  for (const reason of ['child-timeout', 'cancelled', 'session-error: socket hang up']) {
    const safety = assess({ a: reviewed, b: blocked(reason) }, { gate: passedGate })
    assert.equal(safety.safeToContinue, false, reason)
    assert.deepEqual(safety.safetyIssues.map((issue) => issue.taskID), ['b'])
  }
})

test('a session error raised before any child session exists is safe', () => {
  assert.equal(assess({ a: blocked('session-error: no hard slot') }).safeToContinue, true)
  assert.equal(assess({ a: blocked('session-error: model must be provider/id, got hard') }).safeToContinue, true)
})

test('a gate that ran while a child could write must be run again', () => {
  const safety = assess({ a: reviewed, b: blocked('child-timeout') }, { gate: passedGate })
  assert.match(safety.userAction ?? '', /gate ran while a child could still write/)
  const withoutGate = assess({ b: blocked('child-timeout') })
  assert.doesNotMatch(withoutGate.userAction ?? '', /gate ran/)
})

test('a moved HEAD is unsafe and asks to inspect the commits', () => {
  const safety = assess({ a: reviewed }, { status: 'aborted', reason: 'HEAD moved', gate: { ...passedGate, passed: false, headMoved: true, headSha: 'other' } })
  assert.deepEqual(safety.safetyIssues.map((issue) => issue.kind), ['head-moved'])
  assert.match(safety.userAction ?? '', /Inspect the new commits/)
})
