import { execFile } from 'node:child_process'
import { addAbortListener } from 'node:events'

import { isShellAdmissionOpen, lastLines, runShellCommand, shellOutcome, type ShellCommandResult, type ShellLifecycle } from './shell-command.ts'
import type { GateTimingPhase, ShellAttemptPosition, StartTiming, TimingOutcome } from './wave-timings.ts'

export { OUTPUT_TAIL_LINES } from './shell-command.ts'
interface GateSettings extends ShellLifecycle {
  readonly directory: string
  readonly baseSha: string
  readonly proofTimeoutSeconds: number
  readonly attributablePaths: readonly string[]
  readonly startTiming?: StartTiming<GateTimingPhase>
}

export type GateInput = GateSettings & (
  | { readonly proofCommands: readonly string[]; readonly proofStages?: never }
  | { readonly proofStages: readonly (readonly string[])[]; readonly proofCommands?: never }
)

export interface GateCommandResult { readonly command: string; readonly exitCode: number | null; readonly outputTail: string; readonly reason?: ShellCommandResult['reason']; readonly waitedAfterExitMs?: number }
interface OrdinaryGateResult { readonly reason?: never; readonly passed: boolean; readonly headMoved: boolean; readonly headSha: string; readonly commands: readonly GateCommandResult[]; readonly changedPaths: readonly string[]; readonly unattributed: readonly string[] }
interface UnconfirmedGateResult {
  readonly reason: 'shell-cleanup-unconfirmed'
  readonly passed: false
  readonly commands: readonly GateCommandResult[]
  readonly headMoved: boolean | null
  readonly headSha: string | null
  readonly changedPaths: readonly string[] | null
  readonly unattributed: readonly string[] | null
  readonly gitErrors: { readonly head?: string; readonly status?: string }
}
export type GateResult = OrdinaryGateResult | UnconfirmedGateResult

const DIAGNOSTIC_TIMEOUT_MS = 1000
const HEAD_ARGS = ['rev-parse', 'HEAD']
const STATUS_ARGS = ['status', '--porcelain', '-uall']

async function runProofCommand(command: string, directory: string, timeoutSeconds: number, lifecycle: ShellLifecycle, startAttempt?: StartTiming<number>): Promise<GateCommandResult | undefined> {
  if (!isShellAdmissionOpen(lifecycle)) return undefined
  let run = await runShellCommand(command, directory, timeoutSeconds, lifecycle, startAttempt?.(1))
  if (run.reason === 'environment-timeout' && isShellAdmissionOpen(lifecycle)) {
    run = await runShellCommand(command, directory, timeoutSeconds, lifecycle, startAttempt?.(2))
  }
  const waited = run.waitedAfterExitMs === undefined ? {} : { waitedAfterExitMs: run.waitedAfterExitMs }
  const result = { command, exitCode: run.exitCode, outputTail: run.output, ...waited }
  return run.reason === undefined ? result : { ...result, reason: run.reason }
}

async function runCommandRecordingLaunchFailure(command: string, directory: string, timeoutSeconds: number, lifecycle: ShellLifecycle, startAttempt?: StartTiming<number>): Promise<GateCommandResult | undefined> {
  try {
    return await runProofCommand(command, directory, timeoutSeconds, lifecycle, startAttempt)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { command, exitCode: null, outputTail: lastLines(message) }
  }
}

function git(directory: string, args: readonly string[], diagnosticBudget?: AbortSignal): Promise<string> {
  const env = diagnosticBudget ? { ...process.env, GIT_OPTIONAL_LOCKS: '0' } : undefined
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd: directory, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env }, (error, stdout) => {
      subscription?.[Symbol.dispose]()
      if (error) reject(new Error(`git ${args.join(' ')} failed in ${directory}: ${error.message}. Check that the directory is a git repository.`))
      else resolve(stdout)
    })
    const subscription = diagnosticBudget && addAbortListener(diagnosticBudget, (): void => {
      reject(new Error(`git ${args.join(' ')} timed out during unsafe Gate diagnostics in ${directory}.`))
      child.stdin?.destroy()
      child.stdout?.destroy()
      child.stderr?.destroy()
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      child.unref()
    })
  })
}

function bareChangedPath(statusLine: string): string {
  const withoutStatus = statusLine.slice(3)
  return withoutStatus.includes(' -> ') ? withoutStatus.split(' -> ').pop()! : withoutStatus
}

export interface ChecksInput extends ShellLifecycle {
  readonly directory: string
  readonly commands: readonly string[]
  readonly timeoutSeconds: number
  readonly startAttemptTiming?: StartTiming<ShellAttemptPosition>
}

export async function runChecks(input: ChecksInput): Promise<readonly GateCommandResult[]> {
  const results: GateCommandResult[] = []
  const { directory, timeoutSeconds, startAttemptTiming } = input
  for (const [commandIndex, command] of input.commands.entries()) {
    const startAttempt = startAttemptTiming && ((attempt: number) => startAttemptTiming({ attempt, commandIndex }))
    const result = await runCommandRecordingLaunchFailure(command, directory, timeoutSeconds, input, startAttempt)
    if (result === undefined) break
    results.push(result)
    if (result.exitCode !== 0) break
  }
  return results
}

async function runGateCommands(input: GateInput): Promise<readonly GateCommandResult[]> {
  const { directory, proofTimeoutSeconds } = input
  const commands: GateCommandResult[] = []
  if (input.proofStages === undefined) {
    for (const [commandIndex, command] of input.proofCommands.entries()) {
      const result = await runProofCommand(command, directory, proofTimeoutSeconds, input, gateAttemptTiming(input, commandIndex))
      if (result === undefined) break
      commands.push(result)
    }
    return commands
  }
  for (const [stageIndex, stage] of input.proofStages.entries()) {
    if (!isShellAdmissionOpen(input)) break
    const results = await Promise.all(stage.map((command, commandIndex) => runCommandRecordingLaunchFailure(
      command, directory, proofTimeoutSeconds, input, gateAttemptTiming(input, commandIndex, stageIndex),
    )))
    for (const result of results) if (result !== undefined) commands.push(result)
    if (results.some((result) => result?.exitCode !== 0)) break
  }
  return commands
}

function gateAttemptTiming({ startTiming }: GateInput, commandIndex: number, stageIndex?: number): StartTiming<number> | undefined {
  if (!startTiming) return undefined
  return (attempt) => startTiming({
    phase: 'gate-attempt', commandIndex, attempt, ...(stageIndex === undefined ? {} : { stageIndex }),
  })
}

export function shellBatchOutcome(commands: readonly GateCommandResult[], incompleteOutcome: TimingOutcome): TimingOutcome {
  const outcomes = commands.map(shellOutcome)
  return outcomes.find((outcome) => outcome === 'shell-cleanup-unconfirmed')
    ?? outcomes.find((outcome) => outcome === 'cancelled')
    ?? outcomes.find((outcome) => outcome === 'timeout')
    ?? outcomes.find((outcome) => outcome === 'failure')
    ?? incompleteOutcome
}

function changedPathsFrom(status: string): readonly string[] {
  return status.split('\n').filter((line) => line !== '').map(bareChangedPath)
}

function unattributedPaths(input: GateInput, changedPaths: readonly string[]): readonly string[] {
  const attributable = new Set(input.attributablePaths)
  return changedPaths.filter((changedPath) => !attributable.has(changedPath))
}

function ordinaryGateResult(input: GateInput, commands: readonly GateCommandResult[], headSha: string, status: string): OrdinaryGateResult {
  const changedPaths = changedPathsFrom(status)
  const unattributed = unattributedPaths(input, changedPaths)
  const headMoved = headSha !== input.baseSha
  const passed = isShellAdmissionOpen(input) && !headMoved && commands.every((entry) => entry.exitCode === 0) && unattributed.length === 0
  return { passed, headMoved, headSha, commands, changedPaths, unattributed }
}

async function diagnoseGit({ directory, startTiming }: GateInput): Promise<readonly [PromiseSettledResult<string>, PromiseSettledResult<string>]> {
  const budget = new AbortController()
  const finish = startTiming?.({ phase: 'gate-git', mode: 'diagnostic' })
  const deadline = setTimeout((): void => budget.abort(), DIAGNOSTIC_TIMEOUT_MS)
  try {
    const results = await Promise.allSettled([git(directory, HEAD_ARGS, budget.signal), git(directory, STATUS_ARGS, budget.signal)])
    finish?.(budget.signal.aborted ? 'timeout' : results.some((result) => result.status === 'rejected') ? 'failure' : 'success')
    return results
  } finally {
    clearTimeout(deadline)
  }
}

function gitFailure(result: PromiseRejectedResult): string {
  return result.reason instanceof Error ? result.reason.message : String(result.reason)
}

async function unconfirmedGate(input: GateInput, commands: readonly GateCommandResult[]): Promise<UnconfirmedGateResult> {
  const [head, status] = await diagnoseGit(input)
  const headSha = head.status === 'fulfilled' ? head.value.trim() : null
  const changedPaths = status.status === 'fulfilled' ? changedPathsFrom(status.value) : null
  return {
    reason: 'shell-cleanup-unconfirmed', passed: false, commands, headSha, changedPaths,
    headMoved: headSha === null ? null : headSha !== input.baseSha,
    unattributed: changedPaths === null ? null : unattributedPaths(input, changedPaths),
    gitErrors: {
      ...(head.status === 'rejected' ? { head: gitFailure(head) } : {}),
      ...(status.status === 'rejected' ? { status: gitFailure(status) } : {}),
    },
  }
}

export async function runGate(input: GateInput): Promise<GateResult> {
  const lifecycle = { ...input, admission: input.admission ?? new AbortController() }
  const commandCount = input.proofStages?.reduce((total, stage) => total + stage.length, 0) ?? input.proofCommands?.length ?? 0
  const finishShell = commandCount > 0 && isShellAdmissionOpen(lifecycle) ? input.startTiming?.({ phase: 'gate-shell' }) : undefined
  let commands: readonly GateCommandResult[]
  try {
    commands = await runGateCommands(lifecycle)
    finishShell?.(shellBatchOutcome(commands, commands.length < commandCount && input.signal?.aborted ? 'cancelled' : 'success'))
  } catch (error) {
    finishShell?.('failure')
    throw error
  }
  if (lifecycle.admission.signal.aborted) return unconfirmedGate(input, commands)
  const finishGit = input.startTiming?.({ phase: 'gate-git', mode: 'ordinary' })
  let headSha: string
  let status: string
  try {
    headSha = (await git(input.directory, HEAD_ARGS)).trim()
    status = await git(input.directory, STATUS_ARGS)
  } catch (error) {
    finishGit?.('failure')
    throw error
  }
  finishGit?.('success')
  return ordinaryGateResult(lifecycle, commands, headSha, status)
}
