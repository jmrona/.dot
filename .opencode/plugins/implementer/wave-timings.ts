export type TimingOutcome = 'success' | 'failure' | 'timeout' | 'cancelled' | 'shell-cleanup-unconfirmed'
type TimingFailureKind = 'review-verdict'
export type FinishTiming = (outcome: TimingOutcome, failureKind?: TimingFailureKind, atMs?: number) => void
export type StartTiming<Identity> = (identity: Identity) => FinishTiming

export interface ShellAttemptPosition {
  readonly commandIndex: number
  readonly attempt: number
}

export type GateTimingPhase =
  | { readonly phase: 'gate-shell' }
  | { readonly phase: 'gate-git'; readonly mode: 'ordinary' | 'diagnostic' }
  | (ShellAttemptPosition & { readonly phase: 'gate-attempt'; readonly stageIndex?: number })

interface TaskRound {
  readonly taskID: string
  readonly round: number
}

type TimingIdentity =
  | GateTimingPhase
  | (TaskRound & { readonly phase: 'hard-admission' | 'child'; readonly childPhase: 'implement' | 'correct' | 'review' })
  | (TaskRound & { readonly phase: 'task-checks' | 'review-evidence' })
  | (TaskRound & ShellAttemptPosition & { readonly phase: 'check-attempt' })

type TimedPhase = TimingIdentity & {
  readonly startMs: number
  readonly durationMs: number
  readonly outcome: TimingOutcome
  readonly failureKind?: TimingFailureKind
}

export interface WaveTimings {
  readonly totalMs: number
  readonly phases: readonly TimedPhase[]
}

export interface WaveTimingRecorder {
  readonly start: StartTiming<TimingIdentity>
  wallTime(atMs: number): number
  result(): WaveTimings
}

export function createWaveTimings(): WaveTimingRecorder {
  const waveStart = performance.now()
  const wallStart = Date.now()
  const phases: (TimedPhase | undefined)[] = []
  return {
    start(identity: TimingIdentity): FinishTiming {
      const started = performance.now()
      const position = phases.push(undefined) - 1
      return (outcome, failureKind, atMs = performance.now()): void => {
        phases[position] = {
          ...identity, startMs: started - waveStart, durationMs: atMs - started, outcome,
          ...(failureKind === undefined ? {} : { failureKind }),
        }
      }
    },
    wallTime(atMs: number): number {
      return wallStart + Math.floor(atMs - waveStart)
    },
    result(): WaveTimings {
      return { totalMs: performance.now() - waveStart, phases: phases.filter((phase) => phase !== undefined) }
    },
  }
}
