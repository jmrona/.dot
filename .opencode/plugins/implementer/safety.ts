import type { TaskOutcome, WaveResult } from './wave-runner.ts'

export type SafetyIssueKind = 'shell-may-run' | 'child-may-write' | 'head-moved'

export interface SafetyIssue {
  readonly kind: SafetyIssueKind
  readonly taskID?: string
  readonly sessionID?: string
  readonly detail: string
}

export interface WaveSafety {
  readonly safeToContinue: boolean
  readonly safetyIssues: readonly SafetyIssue[]
  readonly userAction?: string
}

type AssessedResult = Pick<WaveResult, 'status' | 'tasks' | 'gate'> & { readonly reason?: string }

const WRITING_PHASES: ReadonlySet<string> = new Set(['implement', 'correct'])
const WRITING_OPERATIONS: ReadonlySet<string> = new Set(['prompt', 'wait'])
const TERMINAL_REASONS: ReadonlySet<string> = new Set(['child-timeout', 'cancelled'])
const NO_SESSION_ERRORS = ['session-error: no hard slot', 'session-error: model must be provider/id']

function describePhase(outcome: TaskOutcome): string {
  const phase = outcome.interruptedPhase
  if (phase === undefined) return 'the phase is unknown'
  const operation = phase.operation === undefined ? '' : `, operation ${phase.operation}`
  return `phase ${phase.phase}, round ${phase.round}${operation}`
}

function phaseMayWrite(outcome: TaskOutcome): boolean {
  const phase = outcome.interruptedPhase
  if (phase === undefined) return true
  if (!WRITING_PHASES.has(phase.phase)) return false
  return phase.operation === undefined || WRITING_OPERATIONS.has(phase.operation)
}

function startedNoSession(reason: string): boolean {
  return NO_SESSION_ERRORS.some((prefix) => reason.startsWith(prefix))
}

function childMayWrite(outcome: TaskOutcome): boolean {
  const reason = outcome.reason
  if (outcome.state !== 'blocked' || reason === undefined) return false
  if (reason === 'child-cleanup-unconfirmed') return true
  if (reason === 'phase-drain-unconfirmed') return phaseMayWrite(outcome)
  if (TERMINAL_REASONS.has(reason)) return true
  return reason.startsWith('session-error:') && !startedNoSession(reason)
}

function taskIssues(tasks: WaveResult['tasks']): SafetyIssue[] {
  return Object.entries(tasks).flatMap(([taskID, outcome]) => {
    if (!childMayWrite(outcome)) return []
    const sessionID = outcome.interruptedPhase?.sessionID
    const issue: SafetyIssue = {
      kind: 'child-may-write', taskID,
      detail: `Task ${taskID} ended with ${outcome.reason} (${describePhase(outcome)}), so its child session may still edit files.`,
    }
    return [sessionID === undefined ? issue : { ...issue, sessionID }]
  })
}

function waveIssues(result: AssessedResult, tasks: readonly SafetyIssue[]): SafetyIssue[] {
  const issues: SafetyIssue[] = []
  if (result.reason === 'shell-cleanup-unconfirmed') {
    issues.push({ kind: 'shell-may-run', detail: 'A check or gate command did not confirm its cleanup, so it or a process it started may still run.' })
  }
  if (result.reason === 'child-cleanup-unconfirmed' && tasks.length === 0) {
    issues.push({ kind: 'child-may-write', detail: 'A child session did not confirm its cleanup, so it may still edit files.' })
  }
  if (result.gate?.headMoved === true) {
    issues.push({ kind: 'head-moved', detail: `HEAD moved to ${result.gate.headSha}, so a subagent committed.` })
  }
  return issues
}

function userAction(issues: readonly SafetyIssue[], gateRan: boolean): string {
  const steps: string[] = []
  if (issues.some((issue) => issue.kind === 'shell-may-run')) {
    steps.push('Check that no command started by this wave is still running, for example with `ps`, and stop it if it is.')
  }
  const children = issues.filter((issue) => issue.kind === 'child-may-write')
  if (children.length > 0) {
    const sessions = children.flatMap((issue) => (issue.sessionID === undefined ? [] : [issue.sessionID]))
    const named = sessions.length > 0 ? ` (${sessions.join(', ')})` : ''
    steps.push(`Open the child sessions of this wave${named} in opencode and confirm that each one is idle or stopped.`)
    if (gateRan) steps.push('The gate ran while a child could still write, so its result does not count. Run the wave again after the cleanup, before any checkpoint or commit.')
  }
  if (issues.some((issue) => issue.kind === 'head-moved')) {
    steps.push('Inspect the new commits and decide whether to keep them. Only the orchestrator commits.')
  }
  steps.push('Until then, do not start another wave, gate, test run or commit in this working tree.')
  return steps.join(' ')
}

export function assessWaveSafety(result: AssessedResult): WaveSafety {
  const tasks = taskIssues(result.tasks)
  const safetyIssues = [...waveIssues(result, tasks), ...tasks]
  if (safetyIssues.length === 0) return { safeToContinue: true, safetyIssues }
  return { safeToContinue: false, safetyIssues, userAction: userAction(safetyIssues, result.gate !== null) }
}
