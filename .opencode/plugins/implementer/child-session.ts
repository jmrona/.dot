import { addAbortListener } from 'node:events'

import type { SlotSemaphore } from '../rate-guard/semaphore.ts'
import type { TimingOutcome } from './wave-timings.ts'

export interface ContextMessage {
  readonly type: string
  readonly content?: readonly { readonly type: string; readonly text?: string }[]
}

export interface ChildSessionApi {
  readonly session: {
    create(input: {
      parentID: string
      agent: string
      model: { providerID: string; id: string }
    }): Promise<{ id: string }>
    prompt(input: { sessionID: string; text: string }): Promise<unknown>
    wait(input: { sessionID: string }): Promise<unknown>
    context(input: { sessionID: string }): Promise<readonly ContextMessage[]>
    interrupt(input: { sessionID: string }): Promise<unknown>
  }
}

export interface ChildRunSpec {
  readonly parentID: string
  readonly agent: string
  readonly model: string
  readonly text: string
  readonly requiredFields: readonly string[]
  readonly slotKey: string
  readonly signal?: AbortSignal
  readonly admissionSignal?: AbortSignal
  readonly onSessionCreated?: (sessionID: string) => void
  readonly startTiming?: (phase: 'hard-admission' | 'child') => FinishChildTiming
}

type FinishChildTiming = (outcome: TimingOutcome, result?: ChildRunResult) => void

export type ChildRunResult =
  | { readonly ok: true; readonly value: Readonly<Record<string, unknown>>; readonly sessionID: string }
  | { readonly ok: false; readonly reason: string; readonly sessionID?: string }

export interface ChildSessionRunner {
  run(spec: ChildRunSpec): Promise<ChildRunResult>
}

export interface ChildSessionDependencies {
  readonly api: ChildSessionApi
  readonly semaphore: SlotSemaphore
  readonly hardModel: string
  readonly timeoutSeconds: number
}

type PhaseOutcome = 'finished' | 'timeout' | 'aborted'

const FENCED_JSON_BLOCK = /```json\s*\n([\s\S]*?)```/g
const CANCELLED: ChildRunResult = { ok: false, reason: 'cancelled' }
const ADMISSION_CLOSED: ChildRunResult = { ok: false, reason: 'admission-closed' }

function admissionFailure({ signal, admissionSignal }: ChildRunSpec): ChildRunResult | undefined {
  if (signal?.aborted) return CANCELLED
  if (admissionSignal?.aborted) return ADMISSION_CLOSED
  return undefined
}

function slotSignal({ signal, admissionSignal }: ChildRunSpec): AbortSignal | undefined {
  return signal && admissionSignal ? AbortSignal.any([signal, admissionSignal]) : signal ?? admissionSignal
}

export function extractLastJsonBlock(text: string): unknown {
  const lastBlock = [...text.matchAll(FENCED_JSON_BLOCK)].at(-1)
  if (!lastBlock) return undefined
  try {
    return JSON.parse(lastBlock[1])
  } catch {
    return undefined
  }
}

function parseModel(model: string): { providerID: string; id: string } | undefined {
  const separator = model.indexOf('/')
  if (separator < 0) return undefined
  return { providerID: model.slice(0, separator), id: model.slice(separator + 1) }
}

function failure(reason: string, sessionID?: string): ChildRunResult {
  return sessionID === undefined ? { ok: false, reason } : { ok: false, reason, sessionID }
}

function sessionError(error: unknown, sessionID?: string): ChildRunResult {
  const message = error instanceof Error ? error.message : String(error)
  return failure(`session-error: ${message}`, sessionID)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function lastAssistantText(messages: readonly ContextMessage[]): string {
  const assistant = messages.filter((message) => message.type === 'assistant').at(-1)
  const parts = assistant?.content ?? []
  return parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('\n')
}

function parseReport(
  messages: readonly ContextMessage[],
  requiredFields: readonly string[],
): Record<string, unknown> | undefined {
  const report = extractLastJsonBlock(lastAssistantText(messages))
  if (!isRecord(report)) return undefined
  return requiredFields.every((field) => field in report) ? report : undefined
}

function raceSessionPhase(
  start: () => Promise<unknown>,
  signal?: AbortSignal,
  timeoutSeconds?: number,
): Promise<PhaseOutcome> {
  if (signal?.aborted) return Promise.resolve('aborted')
  let timer: ReturnType<typeof setTimeout> | undefined
  let abortSubscription: ReturnType<typeof addAbortListener> | undefined
  return new Promise<PhaseOutcome>((resolve, reject) => {
    if (timeoutSeconds !== undefined) timer = setTimeout(() => resolve('timeout'), timeoutSeconds * 1000)
    if (signal) abortSubscription = addAbortListener(signal, (): void => resolve('aborted'))
    void start().then((): void => resolve('finished'), reject)
  }).finally(() => {
    clearTimeout(timer)
    abortSubscription?.[Symbol.dispose]()
  })
}

async function readReport(api: ChildSessionApi, sessionID: string, spec: ChildRunSpec): Promise<ChildRunResult> {
  const report = parseReport(await api.session.context({ sessionID }), spec.requiredFields)
  return report ? { ok: true, value: report, sessionID } : failure('invalid-report', sessionID)
}

async function interruptChild(
  api: ChildSessionApi,
  sessionID: string,
  reason: 'child-timeout' | 'cancelled',
  finish: FinishChildTiming | undefined,
): Promise<ChildRunResult> {
  let result: ChildRunResult
  try {
    await api.session.interrupt({ sessionID })
    result = failure(reason, sessionID)
  } catch (error) {
    result = sessionError(error, sessionID)
  }
  finish?.(reason === 'child-timeout' ? 'timeout' : 'cancelled', result)
  return result
}

function recordResult(finish: FinishChildTiming | undefined, result: ChildRunResult): ChildRunResult {
  if (!finish) return result
  let outcome: TimingOutcome = result.ok ? 'success' : 'failure'
  if (!result.ok && result.reason === 'child-timeout') outcome = 'timeout'
  if (!result.ok && (result.reason === 'cancelled' || result.reason === 'admission-closed')) outcome = 'cancelled'
  finish(outcome, result)
  return result
}

async function runChild(
  dependencies: ChildSessionDependencies,
  spec: ChildRunSpec,
  model: { providerID: string; id: string },
): Promise<ChildRunResult> {
  const { api, timeoutSeconds } = dependencies
  let sessionID: string | undefined
  let finish: FinishChildTiming | undefined
  try {
    const input = { parentID: spec.parentID, agent: spec.agent, model }
    const blocked = admissionFailure(spec)
    if (blocked) return blocked
    finish = spec.startTiming?.('child')
    sessionID = (await api.session.create(input)).id
    try {
      spec.onSessionCreated?.(sessionID)
    } catch (error) {
      if (!spec.signal?.aborted) throw error
    }
    const child = { sessionID }
    const promptOutcome = await raceSessionPhase(
      (): Promise<unknown> => api.session.prompt({ ...child, text: spec.text }),
      spec.signal,
    )
    if (promptOutcome === 'aborted') return await interruptChild(api, sessionID, 'cancelled', finish)
    const waitOutcome = await raceSessionPhase((): Promise<unknown> => api.session.wait(child), spec.signal, timeoutSeconds)
    if (waitOutcome === 'finished') return recordResult(finish, await readReport(api, sessionID, spec))
    return await interruptChild(api, sessionID, waitOutcome === 'timeout' ? 'child-timeout' : 'cancelled', finish)
  } catch (error) {
    return recordResult(finish, sessionError(error, sessionID))
  }
}

async function runWithSlot(dependencies: ChildSessionDependencies, spec: ChildRunSpec): Promise<ChildRunResult> {
  const model = parseModel(spec.model)
  if (!model) return failure(`session-error: model must be provider/id, got ${spec.model}`)
  return runChild(dependencies, spec, model)
}

export function createChildSessionRunner(dependencies: ChildSessionDependencies): ChildSessionRunner {
  const { semaphore, hardModel } = dependencies
  return {
    async run(spec: ChildRunSpec): Promise<ChildRunResult> {
      const blockedBeforeRouting = admissionFailure(spec)
      if (blockedBeforeRouting) return blockedBeforeRouting
      const needsSlot = spec.model === hardModel
      const finishAdmission = needsSlot ? spec.startTiming?.('hard-admission') : undefined
      let hasSlot = false
      try {
        if (needsSlot) {
          hasSlot = await semaphore.acquire(spec.parentID, spec.slotKey, slotSignal(spec))
          const blocked = admissionFailure(spec)
          if (blocked) return recordResult(finishAdmission, blocked)
          if (!hasSlot) return recordResult(finishAdmission, failure('session-error: no hard slot'))
          finishAdmission?.('success')
        }
        return await runWithSlot(dependencies, spec)
      } catch (error) {
        if (!hasSlot) finishAdmission?.('failure')
        throw error
      } finally {
        if (hasSlot) semaphore.release()
      }
    },
  }
}
