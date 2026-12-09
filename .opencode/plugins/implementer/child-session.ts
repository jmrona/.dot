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
  /** Continue this existing child session instead of creating one. Its agent and model stay as created. */
  readonly resumeSessionID?: string
  readonly signal?: AbortSignal
  readonly admissionSignal?: AbortSignal
  readonly onSessionCreated?: (sessionID: string) => void
  readonly startTiming?: (phase: 'hard-admission' | 'child') => FinishChildTiming
  readonly onObservation?: (observation: ChildObservation) => void
  readonly onTerminal?: (terminal: ChildTerminal) => void
  readonly isObserving?: (atMs?: number) => boolean
}

type FinishChildTiming = (outcome: TimingOutcome, result?: ChildRunResult) => void

export type ChildObservation = { readonly atMs: number; readonly sessionID: string } & (
  | { readonly kind: 'session-created' | 'prompt-sent' | 'prompt-accepted' | 'idle' | 'report-started' }
  | { readonly kind: 'easy-phase-started'; readonly operation: 'prompt' | 'wait' }
  | { readonly kind: 'cleanup-started'; readonly trigger: string; readonly deadlineMs: number }
  | { readonly kind: 'cleanup-confirmed'; readonly trigger: string }
  | { readonly kind: 'cleanup-unconfirmed'; readonly trigger: string; readonly interruptError?: string }
)

export type ChildRunResult =
  | { readonly ok: true; readonly value: Readonly<Record<string, unknown>>; readonly sessionID: string }
  | { readonly ok: false; readonly reason: string; readonly sessionID?: string }

export type ChildTerminalOutcome =
  | { readonly status: 'fulfilled'; readonly value: ChildRunResult; readonly outcome: TimingOutcome }
  | { readonly status: 'rejected'; readonly reason: unknown }

export type ChildTerminal = ChildTerminalOutcome & { readonly atMs: number }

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
type RejectPhase = (reason: unknown) => boolean
type StartPhase = (reject: RejectPhase) => Promise<unknown>
interface PromptInput { readonly sessionID: string; readonly text: string }

const CLEANUP_TIMEOUT_MS = 1000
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

export function rejectionMessage(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error)
  } catch {
    return 'Rejection has no readable message'
  }
}

function sessionError(error: unknown, sessionID?: string): ChildRunResult {
  return failure(`session-error: ${rejectionMessage(error)}`, sessionID)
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
  start: StartPhase,
  signal?: AbortSignal,
  timeoutSeconds?: number,
  onFailure?: (reason: unknown) => void,
): Promise<PhaseOutcome> {
  if (signal?.aborted) return Promise.resolve('aborted')
  let timer: ReturnType<typeof setTimeout> | undefined
  let abortSubscription: ReturnType<typeof addAbortListener> | undefined
  return new Promise<PhaseOutcome>((resolve, reject) => {
    let settled = false
    const finish = (outcome: PhaseOutcome): void => {
      if (settled) return
      settled = true
      resolve(outcome)
    }
    const fail: RejectPhase = (reason): boolean => {
      if (settled) return false
      settled = true
      try { onFailure?.(reason) } catch (error) { reject(error); return true }
      reject(reason)
      return true
    }
    if (timeoutSeconds !== undefined) timer = setTimeout(() => finish('timeout'), timeoutSeconds * 1000)
    if (signal) abortSubscription = addAbortListener(signal, (): void => finish('aborted'))
    try { void start(fail).then((): void => finish('finished'), fail) } catch (error) { fail(error) }
  }).finally(() => {
    clearTimeout(timer)
    abortSubscription?.[Symbol.dispose]()
  })
}

async function readReport(api: ChildSessionApi, sessionID: string, spec: ChildRunSpec, terminal: TerminalResult): Promise<ChildRunResult> {
  const atMs = performance.now()
  if (spec.isObserving?.(atMs) === false) return terminal.finish(failure('admission-closed', sessionID))
  try {
    spec.onObservation?.({ kind: 'report-started', sessionID, atMs })
    const messages = await api.session.context({ sessionID })
    const report = parseReport(messages, spec.requiredFields)
    return terminal.finish(report ? { ok: true, value: report, sessionID } : failure('invalid-report', sessionID))
  } catch (error) {
    return terminal.sessionFailure(error, sessionID)
  }
}

async function interruptChild(
  api: ChildSessionApi,
  sessionID: string,
  reason: 'child-timeout' | 'cancelled',
  terminal: TerminalResult,
): Promise<ChildRunResult> {
  let result: ChildRunResult
  try {
    await api.session.interrupt({ sessionID })
    result = failure(reason, sessionID)
  } catch (error) {
    result = sessionError(error, sessionID)
  }
  return terminal.finish(result, reason === 'child-timeout' ? 'timeout' : 'cancelled')
}

export function childTimingOutcome(result: ChildRunResult): TimingOutcome {
  if (result.ok) return 'success'
  if (result.reason === 'child-timeout') return 'timeout'
  return result.reason === 'cancelled' || result.reason === 'admission-closed' ? 'cancelled' : 'failure'
}

class TerminalResult {
  private readonly spec: ChildRunSpec
  private settled: ChildTerminalOutcome | undefined
  private finishTiming: FinishChildTiming | undefined

  constructor(spec: ChildRunSpec) {
    this.spec = spec
  }

  startTiming(): void {
    this.finishTiming = this.spec.startTiming?.('child')
  }

  fulfilledValue(): ChildRunResult | undefined {
    return this.settled?.status === 'fulfilled' ? this.settled.value : undefined
  }

  finish(value: ChildRunResult, outcome: TimingOutcome = childTimingOutcome(value), atMs?: number): ChildRunResult {
    if (this.settled?.status === 'fulfilled') return this.settled.value
    this.publish({ status: 'fulfilled', value, outcome }, atMs)
    this.finishTiming?.(outcome, value)
    return value
  }

  sessionFailure(error: unknown, sessionID?: string, atMs?: number): ChildRunResult {
    return this.fulfilledValue() ?? this.finish(sessionError(error, sessionID), undefined, atMs)
  }

  reject(reason: unknown): never {
    this.publish({ status: 'rejected', reason })
    throw reason
  }

  private publish(outcome: ChildTerminalOutcome, atMs?: number): void {
    if (this.settled) return
    this.settled = outcome
    this.spec.onTerminal?.({ atMs: atMs ?? performance.now(), ...outcome })
  }
}

class HardCustody {
  private sent = false
  private idleAt: number | undefined
  private idleListener: ((atMs: number) => void) | undefined
  private returned = false
  private runFinished = false
  private readonly release: () => void
  private readonly signal: AbortSignal | undefined
  private readonly onClosure: ReturnType<typeof addAbortListener> | undefined

  constructor(release: () => void, signal?: AbortSignal) {
    this.release = release
    this.signal = signal
    this.onClosure = signal && addAbortListener(signal, (): void => this.returnIfSafe())
  }

  send(): void {
    this.sent = true
  }

  confirm(atMs: number, observe: () => void): void {
    if (this.idleAt !== undefined) return
    this.idleAt = atMs
    if (this.runFinished || this.signal?.aborted) this.returnIfSafe()
    observe()
    this.idleListener?.(atMs)
  }

  observeIdle(listener: (atMs: number) => void): () => void {
    this.idleListener = listener
    return (): void => { this.idleListener = undefined }
  }

  idleTime(): number | undefined {
    return this.idleAt
  }

  finishRun(): void {
    this.runFinished = true
    this.returnIfSafe()
  }

  private returnIfSafe(): void {
    if (this.returned || (this.sent && this.idleAt === undefined)) return
    this.returned = true
    this.onClosure?.[Symbol.dispose]()
    this.release()
  }
}

type CleanupResult =
  | { readonly confirmed: true; readonly atMs: number }
  | { readonly confirmed: false; readonly atMs: number; readonly interruptError?: string }

function hardCleanup(
  api: ChildSessionApi, sessionID: string, custody: HardCustody, deadline: number,
  observe: (result: CleanupResult) => void,
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopObservingIdle: (() => void) | undefined
  const settle = (result: CleanupResult): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    stopObservingIdle?.()
    try {
      observe(result)
      resolve()
    } catch (error) {
      reject(error)
    }
  }
  const checkDeadline = (): void => {
    const idleAt = custody.idleTime()
    if (idleAt !== undefined && idleAt < deadline) return settle({ confirmed: true, atMs: idleAt })
    const remaining = deadline - performance.now()
    if (remaining <= 0) settle({ confirmed: false, atMs: deadline })
    else timer = setTimeout(checkDeadline, Math.ceil(remaining))
  }
  checkDeadline()
  if (!settled) {
    stopObservingIdle = custody.observeIdle((atMs): void => {
      if (atMs < deadline) settle({ confirmed: true, atMs })
      else settle({ confirmed: false, atMs: deadline })
    })
  }
  void interrupt(api, sessionID).catch((error: unknown): void => {
    const atMs = performance.now()
    const idleAt = custody.idleTime()
    if (idleAt !== undefined && idleAt < deadline) return settle({ confirmed: true, atMs: idleAt })
    if (atMs >= deadline) return settle({ confirmed: false, atMs: deadline })
    settle({ confirmed: false, atMs, interruptError: rejectionMessage(error) })
  })
  return promise
}

async function interrupt(api: ChildSessionApi, sessionID: string): Promise<unknown> {
  return api.session.interrupt({ sessionID })
}

function beginHardCleanup(
  api: ChildSessionApi, spec: ChildRunSpec, sessionID: string, custody: HardCustody, trigger: string,
  onSettled?: (atMs: number) => void,
): Promise<void> {
  const startedAt = performance.now()
  const deadlineMs = startedAt + CLEANUP_TIMEOUT_MS
  spec.onObservation?.({ kind: 'cleanup-started', sessionID, trigger, atMs: startedAt, deadlineMs })
  return hardCleanup(api, sessionID, custody, deadlineMs, (result): void => {
    const kind = result.confirmed ? 'cleanup-confirmed' : 'cleanup-unconfirmed'
    const interruptError = result.confirmed ? undefined : result.interruptError
    spec.onObservation?.({ kind, sessionID, trigger, atMs: result.atMs, ...(interruptError === undefined ? {} : { interruptError }) })
    onSettled?.(Math.max(startedAt, result.atMs))
  })
}

async function finishHardCleanup(
  api: ChildSessionApi, spec: ChildRunSpec, sessionID: string, custody: HardCustody, trigger: string,
  recoverIdle: () => Promise<void>, terminal: TerminalResult,
): Promise<ChildRunResult> {
  const failureResult = failure(trigger, sessionID)
  const cleanup = beginHardCleanup(api, spec, sessionID, custody, trigger, (atMs): void => {
    terminal.finish(failureResult, undefined, atMs)
  })
  void recoverIdle().catch(() => undefined)
  await cleanup
  return failureResult
}

interface ActiveHardPhase {
  readonly reject: RejectPhase
  readonly terminal: TerminalResult
}

async function promptHardChild(
  api: ChildSessionApi, input: PromptInput, spec: ChildRunSpec, custody: HardCustody, phase: ActiveHardPhase,
): Promise<unknown> {
  const { sessionID } = input
  const atMs = performance.now()
  custody.send()
  let response: Promise<unknown>
  try {
    response = api.session.prompt(input)
  } catch (error) {
    response = Promise.reject(error)
  } finally {
    spec.onObservation?.({ kind: 'prompt-sent', sessionID, atMs })
  }
  try {
    await response
  } catch (error) {
    observeHardAbsence(error, spec, sessionID, custody, phase)
    throw error
  }
  spec.onObservation?.({ kind: 'prompt-accepted', sessionID, atMs: performance.now() })
}

function isExactSessionAbsence(error: unknown, sessionID: string): boolean {
  return isRecord(error) && error._tag === 'Session.NotFoundError' && error.sessionID === sessionID
}

function confirmHardIdle(spec: ChildRunSpec, sessionID: string, custody: HardCustody, atMs: number = performance.now()): void {
  custody.confirm(atMs, (): void => spec.onObservation?.({ kind: 'idle', sessionID, atMs }))
}

function observeHardAbsence(
  error: unknown, spec: ChildRunSpec, sessionID: string, custody: HardCustody, phase?: ActiveHardPhase,
): void {
  if (!isExactSessionAbsence(error, sessionID)) return
  const atMs = performance.now()
  const terminal = phase?.reject(error) ? phase.terminal : undefined
  try {
    confirmHardIdle(spec, sessionID, custody, atMs)
  } finally {
    terminal?.sessionFailure(error, sessionID, atMs)
  }
}

async function waitForHardChild(
  api: ChildSessionApi, sessionID: string, spec: ChildRunSpec, custody: HardCustody, phase?: ActiveHardPhase,
): Promise<void> {
  try {
    await api.session.wait({ sessionID })
  } catch (error) {
    observeHardAbsence(error, spec, sessionID, custody, phase)
    throw error
  }
  confirmHardIdle(spec, sessionID, custody)
}

function waitInCustody(api: ChildSessionApi, spec: ChildRunSpec, sessionID: string, custody: HardCustody): void {
  const { signal } = spec
  const cancel = (): void => {
    if (custody.idleTime() === undefined) void beginHardCleanup(api, spec, sessionID, custody, 'cancelled').catch(() => undefined)
  }
  const subscription = signal && !signal.aborted ? addAbortListener(signal, cancel) : undefined
  if (signal?.aborted) cancel()
  const stopIfIdle = (): void => {
    if (custody.idleTime() !== undefined) subscription?.[Symbol.dispose]()
  }
  void waitForHardChild(api, sessionID, spec, custody).then(stopIfIdle, stopIfIdle)
}

async function observeHardPrompt(
  spec: ChildRunSpec, startPrompt: StartPhase, startWait: StartPhase, timeoutSeconds: number,
): Promise<PhaseOutcome | 'custody-only'> {
  const promptOutcome = await raceSessionPhase(startPrompt, spec.signal)
  if (promptOutcome !== 'finished') return promptOutcome
  if (spec.signal?.aborted) return 'aborted'
  if (spec.isObserving?.() === false) return 'custody-only'
  return raceSessionPhase(startWait, spec.signal, timeoutSeconds)
}

async function runHardPrompt(
  dependencies: ChildSessionDependencies, spec: ChildRunSpec, input: PromptInput, custody: HardCustody, terminal: TerminalResult,
): Promise<ChildRunResult> {
  const { api, timeoutSeconds } = dependencies
  const { sessionID } = input
  const wait = (phase?: ActiveHardPhase): Promise<void> => waitForHardChild(api, sessionID, spec, custody, phase)
  const waitIfNeeded = async (): Promise<void> => {
    if (custody.idleTime() === undefined) await wait()
  }
  let prompt: Promise<unknown> | undefined
  let normalWait: Promise<void> | undefined
  const recoverIdle = async (): Promise<void> => {
    if (!prompt) return
    await prompt
    return normalWait ? normalWait.catch(waitIfNeeded) : waitIfNeeded()
  }
  const startPrompt: StartPhase = (reject): Promise<unknown> => prompt = promptHardChild(api, input, spec, custody, { reject, terminal })
  const startWait: StartPhase = (reject): Promise<void> => normalWait = wait({ reject, terminal })
  let outcome: PhaseOutcome | 'custody-only'
  try {
    outcome = await observeHardPrompt(spec, startPrompt, startWait, timeoutSeconds)
  } catch (error) {
    const decided = terminal.fulfilledValue()
    if (decided) return decided
    return finishHardCleanup(api, spec, sessionID, custody, `session-error: ${rejectionMessage(error)}`, recoverIdle, terminal)
  }
  if (outcome === 'custody-only') {
    waitInCustody(api, spec, sessionID, custody)
    return terminal.finish(failure('admission-closed', sessionID))
  }
  if (outcome === 'finished') return spec.signal?.aborted
    ? terminal.finish(failure('cancelled', sessionID))
    : readReport(api, sessionID, spec, terminal)
  const trigger = outcome === 'timeout' ? 'child-timeout' : 'cancelled'
  return finishHardCleanup(api, spec, sessionID, custody, trigger, recoverIdle, terminal)
}

async function runEasyPrompt(
  dependencies: ChildSessionDependencies, spec: ChildRunSpec, input: PromptInput, terminal: TerminalResult,
): Promise<ChildRunResult> {
  const { api, timeoutSeconds } = dependencies
  const { sessionID } = input
  const fail = (reason: unknown): void => { terminal.sessionFailure(reason, sessionID) }
  const promptOutcome = await raceSessionPhase((): Promise<unknown> => {
    spec.onObservation?.({ kind: 'easy-phase-started', operation: 'prompt', sessionID, atMs: performance.now() })
    return api.session.prompt(input)
  }, spec.signal, undefined, fail)
  if (promptOutcome === 'aborted') return interruptChild(api, sessionID, 'cancelled', terminal)
  if (spec.isObserving?.() === false) return terminal.finish(failure('admission-closed', sessionID))
  const waitOutcome = await raceSessionPhase((): Promise<unknown> => {
    spec.onObservation?.({ kind: 'easy-phase-started', operation: 'wait', sessionID, atMs: performance.now() })
    return api.session.wait({ sessionID })
  }, spec.signal, timeoutSeconds, fail)
  if (waitOutcome === 'finished') return readReport(api, sessionID, spec, terminal)
  return interruptChild(api, sessionID, waitOutcome === 'timeout' ? 'child-timeout' : 'cancelled', terminal)
}

function notifyCreated(spec: ChildRunSpec, sessionID: string): void {
  try {
    spec.onSessionCreated?.(sessionID)
  } catch (error) {
    if (!spec.signal?.aborted) throw error
  }
}

async function runCreatedChild(
  dependencies: ChildSessionDependencies, spec: ChildRunSpec, sessionID: string,
  terminal: TerminalResult, custody?: HardCustody,
): Promise<ChildRunResult> {
  spec.onObservation?.({ kind: 'session-created', sessionID, atMs: performance.now() })
  if (spec.isObserving?.() === false) return terminal.finish(failure(spec.signal?.aborted ? 'cancelled' : 'admission-closed', sessionID))
  if (!spec.signal?.aborted && spec.admissionSignal?.aborted) {
    return terminal.finish(failure('admission-closed', sessionID))
  }
  notifyCreated(spec, sessionID)
  const text = admissionFailure(spec) ? '' : spec.text
  if (spec.signal?.aborted) return interruptChild(dependencies.api, sessionID, 'cancelled', terminal)
  if (spec.admissionSignal?.aborted) return terminal.finish(failure('admission-closed', sessionID))
  const input = { sessionID, text }
  return custody
    ? runHardPrompt(dependencies, spec, input, custody, terminal)
    : runEasyPrompt(dependencies, spec, input, terminal)
}

async function runChild(
  dependencies: ChildSessionDependencies,
  spec: ChildRunSpec,
  model: { providerID: string; id: string },
  terminal: TerminalResult,
  custody?: HardCustody,
): Promise<ChildRunResult> {
  let sessionID: string | undefined
  try {
    const input = { parentID: spec.parentID, agent: spec.agent, model }
    const blocked = admissionFailure(spec)
    if (blocked) return terminal.finish(blocked)
    terminal.startTiming()
    const afterTiming = admissionFailure(spec)
    if (afterTiming) return terminal.finish(afterTiming)
    sessionID = spec.resumeSessionID ?? (await dependencies.api.session.create(input)).id
    return await runCreatedChild(dependencies, spec, sessionID, terminal, custody)
  } catch (error) {
    return terminal.sessionFailure(error, sessionID)
  }
}

async function runWithSlot(dependencies: ChildSessionDependencies, spec: ChildRunSpec, terminal: TerminalResult, custody?: HardCustody): Promise<ChildRunResult> {
  const model = parseModel(spec.model)
  if (!model) return terminal.finish(failure(`session-error: model must be provider/id, got ${spec.model}`))
  return runChild(dependencies, spec, model, terminal, custody)
}

export function createChildSessionRunner(dependencies: ChildSessionDependencies): ChildSessionRunner {
  const { semaphore, hardModel } = dependencies
  return {
    async run(spec: ChildRunSpec): Promise<ChildRunResult> {
      const terminal = new TerminalResult(spec)
      let finishAdmission: FinishChildTiming | undefined
      let custody: HardCustody | undefined
      try {
        const blockedBeforeRouting = admissionFailure(spec)
        if (blockedBeforeRouting) return terminal.finish(blockedBeforeRouting)
        const needsSlot = spec.model === hardModel
        if (needsSlot) {
          finishAdmission = spec.startTiming?.('hard-admission')
          const signal = slotSignal(spec)
          const hasSlot = await semaphore.acquire(spec.parentID, spec.slotKey, signal)
          if (hasSlot) custody = new HardCustody(() => semaphore.release(), signal)
          const blocked = admissionFailure(spec)
          if (blocked || !hasSlot) {
            const result = blocked ?? failure('session-error: no hard slot')
            finishAdmission?.(childTimingOutcome(result), result)
            return terminal.finish(result)
          }
          finishAdmission?.('success')
        }
        return await runWithSlot(dependencies, spec, terminal, custody)
      } catch (error) {
        if (!custody) finishAdmission?.('failure')
        return terminal.reject(error)
      } finally {
        custody?.finishRun()
      }
    },
  }
}
