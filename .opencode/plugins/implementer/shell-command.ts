import { spawn, type ChildProcess } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

import type { Redactor } from './redact.ts'
import type { FinishTiming, TimingOutcome } from './wave-timings.ts'

const TERM_GRACE_MS = 250
const CONFIRMATION_GRACE_MS = 500
const GROUP_PROBE_INTERVAL_MS = 25
const MAX_TIMER_MS = 2 ** 31 - 1
const OUTPUT_TAIL_BYTES = 64 * 1024
const REPORTED_WAIT_AFTER_EXIT_MS = 1000
export const OUTPUT_TAIL_LINES = 40

export type ShellLog = (text: string) => void

export interface ShellLifecycle {
  readonly signal?: AbortSignal
  readonly admission?: AbortController
  readonly log?: ShellLog
  readonly redact?: Redactor
}

export function fileLog(logFile: string): ShellLog {
  try {
    mkdirSync(dirname(logFile), { recursive: true })
  } catch {
    return () => {}
  }
  return (text) => {
    try {
      appendFileSync(logFile, text)
    } catch {
      // The log is a diagnostic aid. A write failure must not change a command result.
    }
  }
}

function stamp(): string {
  return new Date().toISOString()
}

export interface ShellCommandResult {
  readonly exitCode: number | null
  readonly output: string
  readonly reason?: CleanupTrigger | 'shell-cleanup-unconfirmed'
  readonly waitedAfterExitMs?: number
}

type CleanupTrigger = 'environment-timeout' | 'cancelled'

export function shellOutcome({ exitCode, reason }: Pick<ShellCommandResult, 'exitCode' | 'reason'>): TimingOutcome {
  if (reason === 'environment-timeout') return 'timeout'
  return reason ?? (exitCode === 0 ? 'success' : 'failure')
}

export function isShellAdmissionOpen(lifecycle: ShellLifecycle): boolean {
  return !lifecycle.admission?.signal.aborted && !lifecycle.signal?.aborted
}

export function lastLines(output: string, markLineTruncation: boolean = false): string {
  const content = output.endsWith('\n') ? output.slice(0, -1) : output
  const lines = content.split('\n')
  const tail = lines.slice(-OUTPUT_TAIL_LINES).join('\n').trimEnd()
  return markLineTruncation && lines.length > OUTPUT_TAIL_LINES ? `[output truncated by line limit]\n${tail}`.trimEnd() : tail
}

class OutputTail {
  private readonly bytes = Buffer.alloc(OUTPUT_TAIL_BYTES)
  private length = 0
  private wasTruncated = false

  append(chunk: Buffer): void {
    const overflow = this.length + chunk.length - OUTPUT_TAIL_BYTES
    if (overflow > 0) {
      this.wasTruncated = true
      this.bytes.copyWithin(0, overflow, this.length)
      this.length = Math.max(0, this.length - overflow)
    }
    const start = Math.max(0, chunk.length - OUTPUT_TAIL_BYTES)
    this.length += chunk.copy(this.bytes, this.length, start)
  }

  format(markLineTruncation: boolean): string {
    const lines = lastLines(this.bytes.toString('utf8', 0, this.length), markLineTruncation && !this.wasTruncated)
    return this.wasTruncated ? `[output truncated by byte limit]\n${lines}`.trimEnd() : lines
  }
}

function groupHasDisappeared(pid: number | undefined): boolean {
  if (pid === undefined) return false
  try {
    process.kill(-pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

class ShellAttempt {
  private readonly child: ChildProcess
  private readonly launchFailed: boolean
  private readonly output = new OutputTail()
  private readonly deadlineAt: number
  private deadline?: NodeJS.Timeout
  private readonly abortSubscription?: ReturnType<typeof addAbortListener>
  private readonly lifecycle: ShellLifecycle
  private readonly resolve: (result: ShellCommandResult) => void
  private leaderExited = false
  private readonly startedAt = performance.now()
  private exitedAt?: number
  private readonly log: ShellLog
  private readonly redact: Redactor
  private readonly command: string
  private pendingLogLine = ''
  private closedNaturally = false
  private settled = false
  private trigger?: CleanupTrigger
  private escalation?: NodeJS.Timeout
  private confirmationLimit?: NodeJS.Timeout
  private probe?: NodeJS.Timeout

  constructor(
    command: string, directory: string, timeoutSeconds: number,
    lifecycle: ShellLifecycle, resolve: (result: ShellCommandResult) => void,
  ) {
    this.lifecycle = lifecycle
    this.resolve = resolve
    this.redact = lifecycle.redact ?? ((text: string): string => text)
    this.command = this.redact(command)
    this.log = lifecycle.log ?? ((): void => {})
    this.log(`\n[${stamp()}] START ${this.command}\n`)
    this.child = spawn('sh', ['-c', command], { cwd: directory, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    this.launchFailed = this.child.pid === undefined
    this.deadlineAt = performance.now() + timeoutSeconds * 1000
    this.scheduleDeadline()
    const { signal } = lifecycle
    this.abortSubscription = signal && addAbortListener(signal, (): void => this.startCleanup('cancelled'))
    this.child.once('exit', this.observeExit).once('close', this.onClose).on('error', this.appendError)
    this.child.stdout?.on('data', this.append)
    this.child.stderr?.on('data', this.append)
  }

  private scheduleDeadline = (): void => {
    const remaining = this.deadlineAt - performance.now()
    if (remaining <= 0) {
      this.startCleanup('environment-timeout')
      return
    }
    const delay = Math.min(MAX_TIMER_MS, Math.max(1, Math.ceil(remaining)))
    this.deadline = setTimeout(this.scheduleDeadline, delay)
  }

  private append = (chunk: Buffer): void => {
    this.output.append(chunk)
    if (this.lifecycle.log !== undefined) this.logCompleteLines(chunk.toString('utf8'))
  }

  // A secret can be split across chunks, so the log receives whole lines only, each redacted.
  private logCompleteLines(text: string): void {
    const lines = (this.pendingLogLine + text).split('\n')
    this.pendingLogLine = lines.pop() ?? ''
    if (lines.length > 0) this.log(`${this.redact(lines.join('\n'))}\n`)
  }

  private flushLogLine(): void {
    if (this.pendingLogLine === '') return
    this.log(`${this.redact(this.pendingLogLine)}\n`)
    this.pendingLogLine = ''
  }
  private appendError = (error: Error): void => this.append(Buffer.from(`${error.message}\n`))
  private observeExit = (): void => {
    if (this.exitedAt === undefined) {
      this.exitedAt = performance.now()
      this.log(`[${stamp()}] EXIT ${this.command} after ${Math.round(this.exitedAt - this.startedAt)} ms; waiting for its output to close\n`)
    }
    this.leaderExited = true
  }

  private finish(exitCode: number | null, reason?: ShellCommandResult['reason']): void {
    if (this.settled) return
    this.settled = true
    clearTimeout(this.deadline)
    clearTimeout(this.escalation)
    clearTimeout(this.confirmationLimit)
    clearInterval(this.probe)
    this.abortSubscription?.[Symbol.dispose]()
    this.child.off('exit', this.observeExit).off('close', this.onClose).off('error', this.appendError)
    this.child.stdout?.off('data', this.append)
    this.child.stderr?.off('data', this.append)
    const output = this.redact(this.output.format(reason === 'shell-cleanup-unconfirmed'))
    this.flushLogLine()
    const endedAt = performance.now()
    const waitedMs = this.exitedAt === undefined ? undefined : Math.round(endedAt - this.exitedAt)
    const waited = waitedMs !== undefined && waitedMs >= REPORTED_WAIT_AFTER_EXIT_MS ? { waitedAfterExitMs: waitedMs } : {}
    this.log(`[${stamp()}] END ${this.command} exit=${exitCode} reason=${reason ?? '-'} duration=${Math.round(endedAt - this.startedAt)} ms waitedAfterExit=${waitedMs ?? '-'} ms\n`)
    this.resolve(reason === undefined ? { exitCode, output, ...waited } : { exitCode, output, reason, ...waited })
  }

  private abandon = (): void => {
    if (this.closedNaturally && this.confirm()) return
    this.lifecycle.admission?.abort()
    this.finish(null, 'shell-cleanup-unconfirmed')
    this.child.stdin?.destroy()
    this.child.stdout?.destroy()
    this.child.stderr?.destroy()
    this.child.unref()
  }

  private signalOwnedGroup(signal: NodeJS.Signals): void {
    const { pid, exitCode, signalCode } = this.child
    if (pid === undefined || this.leaderExited || exitCode !== null || signalCode !== null) return
    try {
      process.kill(-pid, signal)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') this.appendError(error as Error)
    }
  }

  private startCleanup(reason: CleanupTrigger): void {
    if (this.trigger !== undefined || this.settled || this.launchFailed) return
    this.trigger = performance.now() >= this.deadlineAt ? 'environment-timeout' : reason
    clearTimeout(this.deadline)
    this.signalOwnedGroup('SIGTERM')
    this.escalation = setTimeout((): void => this.signalOwnedGroup('SIGKILL'), TERM_GRACE_MS)
    this.confirmationLimit = setTimeout(this.abandon, TERM_GRACE_MS + CONFIRMATION_GRACE_MS)
  }

  private confirm = (): boolean => {
    if (!groupHasDisappeared(this.child.pid)) return false
    this.finish(null, this.trigger)
    return true
  }

  private onClose = (exitCode: number | null): void => {
    this.observeExit()
    this.closedNaturally = true
    if (performance.now() >= this.deadlineAt) this.startCleanup('environment-timeout')
    if (this.trigger === undefined) {
      this.finish(exitCode)
    } else if (!this.confirm()) {
      this.probe = setInterval(this.confirm, GROUP_PROBE_INTERVAL_MS)
    }
  }
}

export function runShellCommand(command: string, directory: string, timeoutSeconds: number, lifecycle: ShellLifecycle, finish?: FinishTiming): Promise<ShellCommandResult> {
  return new Promise<ShellCommandResult>((resolve, reject) => {
    try {
      new ShellAttempt(command, directory, timeoutSeconds, lifecycle, (result): void => {
        finish?.(shellOutcome(result))
        resolve(result)
      })
    } catch (error) {
      finish?.('failure')
      reject(error)
    }
  })
}
