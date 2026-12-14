import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { applySwitch, type ModeSwitchApi } from '../mode-switch/index.ts'
import { loadHardLimit } from '../rate-guard/config.ts'
import { createSlotSemaphore, type SlotSemaphore } from '../rate-guard/semaphore.ts'
import { createChildSessionRunner, type ChildSessionApi } from './child-session.ts'
import { readWorkingBase, runGate, type GateInput, type GateResult, type WorkingBase } from './gate.ts'
import { assessWaveSafety } from './safety.ts'
import { clearProgressFiles, createProgressRecorder, keepsProgressFiles, progressFilePath, startWave, type ProgressRecorder } from './progress.ts'
import { DEFAULT_MAX_WAVE_SIZE, planWave, type WavePlan } from './wave-plan.ts'
import { needsWorkingBase, withDefaultModels, withPlaceholderBase, withWorkingBase } from './wave-defaults.ts'
import { runWave, type PromptTemplates, type WaveResult } from './wave-runner.ts'

export const HARD_MODEL = 'openai/hard'
export const DEFAULT_CHILD_TIMEOUT_SECONDS = 1800
export const PROMPT_TEMPLATE_DIRECTORY = fileURLToPath(new URL('../../skills/subagent-driven-development/', import.meta.url))
export const PROGRESS_DIRECTORY = fileURLToPath(new URL('./progress/', import.meta.url))

const TEXT_BLOCK_OPENING = '```text\n'
const BLOCK_INDENT = /^ {4}/
const OMITTED_TDD_EVIDENCE = {
  omitted: true,
  reason: 'TDD evidence nesting exceeds the JSON serialisation limit. Use a shallower evidence structure.',
} as const
const OMITTED_REPORT_FIELD = {
  omitted: true,
  reason: 'Report field nesting exceeds the JSON serialisation limit. Use a shallower structure.',
} as const

function childPromptBody(template: string, fileName: string): string {
  const start = template.lastIndexOf(TEXT_BLOCK_OPENING)
  const end = template.indexOf('\n```', start + TEXT_BLOCK_OPENING.length)
  if (start < 0 || end < 0) {
    throw new Error(`${fileName} has no closed text block holding the child prompt. Restore the "Use this prompt" text block.`)
  }
  const body = template.slice(start + TEXT_BLOCK_OPENING.length, end)
  return body.split('\n').map((line) => line.replace(BLOCK_INDENT, '')).join('\n')
}

async function readChildPrompt(directory: string, fileName: string): Promise<string> {
  return childPromptBody(await readFile(join(directory, fileName), 'utf8'), fileName)
}

export async function readPromptTemplates(directory: string): Promise<PromptTemplates> {
  const [implementer, reviewer] = await Promise.all([
    readChildPrompt(directory, 'implementer-prompt.md'),
    readChildPrompt(directory, 'reviewer-prompt.md'),
  ])
  return { implementer, reviewer }
}

const IMPLEMENT_WAVE_DESCRIPTION =
  'Run one wave of the approved implementation plan. Call it once per wave of the subagent-driven-development skill, after the user approved the design. It blocks until the wave ends and returns the wave result as JSON.'

export interface ImplementWaveContext {
  readonly sessionID: string
  readonly agent: string
  readonly signal?: AbortSignal
}

export interface ImplementWaveOutput {
  readonly output: string
  readonly content: string
  readonly metadata: { readonly status: string }
}

export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly input: unknown
  readonly output: unknown
  readonly execute: (args: unknown, ctx: ImplementWaveContext) => Promise<ImplementWaveOutput>
}

export interface ImplementerApi {
  readonly session: ModeSwitchApi['session'] &
    ChildSessionApi['session'] & {
      get(input: { sessionID: string }): Promise<{ id: string; parentID?: string; location?: { directory: string } }>
    }
  readonly agent: ModeSwitchApi['agent']
  readonly tool: ModeSwitchApi['tool'] & {
    transform(callback: (draft: { add(tool: ToolDefinition): void }) => void): Promise<unknown>
  }
}

export interface ImplementWaveDependencies {
  readonly api: ImplementerApi
  readonly semaphore: SlotSemaphore
  readonly prompts: PromptTemplates
  readonly runGate: (input: GateInput) => Promise<GateResult>
  readonly progressDirectory: string
  readonly maxWaveSize?: number
  readonly readWorkingBase?: (directory: string) => Promise<WorkingBase>
}

type WaveKind = Extract<WavePlan, { kind: 'wave' }>

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function exceedsSerialisationDepth(error: unknown): boolean {
  return error instanceof RangeError && /^Maximum call stack size exceeded\.?$/.test(error.message)
}

function serialiseWaveResult(result: WaveResult & { readonly rootAgentSwitch: string }): string {
  try {
    return JSON.stringify(result, null, 2)
  } catch (error: unknown) {
    if (!exceedsSerialisationDepth(error)) throw error
    const tasks = { ...result.tasks }
    for (const [id, outcome] of Object.entries(result.tasks)) {
      if (outcome.report === null) continue
      if (result.status === 'aborted') {
        const report = Object.fromEntries(Object.entries(outcome.report))
        for (const [field, value] of Object.entries(outcome.report)) {
          try {
            JSON.stringify({ tasks: { [id]: { report: { [field]: value } } } }, null, 2)
          } catch (probeError: unknown) {
            if (!exceedsSerialisationDepth(probeError)) throw probeError
            report[field] = field === 'tddEvidence' ? OMITTED_TDD_EVIDENCE : OMITTED_REPORT_FIELD
          }
        }
        tasks[id] = { ...outcome, report }
        continue
      }
      try {
        const report = { tddEvidence: outcome.report.tddEvidence }
        JSON.stringify({ tasks: { [id]: { report } } }, null, 2)
      } catch (probeError: unknown) {
        if (!exceedsSerialisationDepth(probeError)) throw probeError
        tasks[id] = { ...outcome, report: { ...outcome.report, tddEvidence: OMITTED_TDD_EVIDENCE } }
      }
    }
    return JSON.stringify({ ...result, tasks }, null, 2)
  }
}

function toOutput(result: Record<string, unknown> & { status: string }, text: string = JSON.stringify(result, null, 2)): ImplementWaveOutput {
  return { output: text, content: text, metadata: { status: result.status } }
}

async function switchRootToBuild(api: ImplementerApi, context: ImplementWaveContext): Promise<string> {
  let failure: string | undefined
  const recordingApi: ImplementerApi = {
    ...api,
    session: {
      ...api.session,
      switchAgent: async (input) => {
        try {
          await api.session.switchAgent(input)
        } catch (error) {
          failure = errorMessage(error)
          throw error
        }
      },
    },
  }
  await applySwitch(recordingApi, context.sessionID, context.agent, 'build', 'implement_wave')
  if (failure !== undefined) return `failed: ${failure}`
  return context.agent === 'build' ? 'already-build' : 'switched'
}

async function rootDirectory(api: ImplementerApi, sessionID: string): Promise<string | undefined> {
  return (await api.session.get({ sessionID })).location?.directory
}

const MISSING_DIRECTORY_REASON =
  'The root session reports no working directory in session.get location.directory. Start the wave from a session that has a project directory.'

function createWaveProgressRecorder(dependencies: ImplementWaveDependencies, context: ImplementWaveContext): ProgressRecorder {
  const startedAt = Date.now()
  const keep = keepsProgressFiles(process.env)
  const fileName = keep ? `${context.sessionID}-${startedAt}` : context.sessionID
  return createProgressRecorder(
    progressFilePath(dependencies.progressDirectory, fileName),
    startWave(context.sessionID, startedAt),
    console.warn,
    keep,
  )
}

async function runPlannedWave(
  dependencies: ImplementWaveDependencies,
  plan: WaveKind,
  context: ImplementWaveContext,
  directory: string,
) {
  const timeoutSeconds = plan.args.childTimeoutSeconds ?? DEFAULT_CHILD_TIMEOUT_SECONDS
  const runner = createChildSessionRunner({
    api: dependencies.api,
    semaphore: dependencies.semaphore,
    hardModel: HARD_MODEL,
    timeoutSeconds,
  })
  return runWave(plan, {
    prompts: dependencies.prompts,
    runChild: (spec) => runner.run(spec),
    runGate: dependencies.runGate,
    directory,
    timeoutSeconds,
    rootSessionID: context.sessionID,
    signal: context.signal,
    progress: createWaveProgressRecorder(dependencies, context),
  })
}

async function executeWave(
  dependencies: ImplementWaveDependencies,
  plan: WaveKind,
  context: ImplementWaveContext,
): Promise<ImplementWaveOutput> {
  const rootAgentSwitch = await switchRootToBuild(dependencies.api, context)
  const directory = await rootDirectory(dependencies.api, context.sessionID)
  if (directory === undefined) {
    return toOutput({ status: 'aborted', reason: MISSING_DIRECTORY_REASON, rootAgentSwitch })
  }
  const wave = await runPlannedWave(dependencies, plan, context, directory)
  const result = { ...wave, baseSha: plan.args.baseSha, rootAgentSwitch, ...assessWaveSafety(wave) }
  return toOutput(result, serialiseWaveResult(result))
}

const MISSING_BASE_REASON =
  'implement_wave could not read baseSha and dirtyAtBase from git. Pass both explicitly, from git rev-parse HEAD and git status --porcelain -uall.'

async function resolveWorkingBase(
  dependencies: ImplementWaveDependencies,
  input: unknown,
  context: ImplementWaveContext,
): Promise<{ readonly input: unknown } | { readonly problem: string }> {
  if (!needsWorkingBase(input)) return { input }
  try {
    const directory = await rootDirectory(dependencies.api, context.sessionID)
    if (directory === undefined) return { problem: `${MISSING_BASE_REASON} ${MISSING_DIRECTORY_REASON}` }
    return { input: withWorkingBase(input, await (dependencies.readWorkingBase ?? readWorkingBase)(directory)) }
  } catch (error) {
    return { problem: `${MISSING_BASE_REASON} ${errorMessage(error)}` }
  }
}

export async function executeImplementWave(
  dependencies: ImplementWaveDependencies,
  rawInput: unknown,
  context: ImplementWaveContext,
): Promise<ImplementWaveOutput> {
  const maxWaveSize = dependencies.maxWaveSize ?? DEFAULT_MAX_WAVE_SIZE
  const withModels = withDefaultModels(rawInput)
  const preview = planWave(withPlaceholderBase(withModels), maxWaveSize)
  if (preview.kind === 'invalid') return toOutput({ status: 'invalid-args', problem: preview.problem })
  if (preview.kind === 'nothing-to-run') {
    return toOutput({ status: 'nothing-to-run', held: preview.held, remaining: preview.remaining })
  }
  const resolved = await resolveWorkingBase(dependencies, withModels, context)
  if ('problem' in resolved) return toOutput({ status: 'invalid-args', problem: resolved.problem })
  const plan = planWave(resolved.input, maxWaveSize)
  if (plan.kind === 'invalid') return toOutput({ status: 'invalid-args', problem: plan.problem })
  if (plan.kind === 'nothing-to-run') {
    return toOutput({ status: 'nothing-to-run', held: plan.held, remaining: plan.remaining })
  }
  return executeWave(dependencies, plan, context)
}

export function registerImplementWave(
  dependencies: ImplementWaveDependencies,
  schemas: { readonly input: unknown; readonly output: unknown },
): Promise<unknown> {
  return dependencies.api.tool.transform((draft) =>
    draft.add({
      name: 'implement_wave',
      description: IMPLEMENT_WAVE_DESCRIPTION,
      input: schemas.input,
      output: schemas.output,
      execute: (args, ctx) => executeImplementWave(dependencies, args, ctx),
    }),
  )
}

export interface SchemaModule {
  Struct(fields: Record<string, unknown>): unknown
  String: unknown
  Number: unknown
  Array(item: unknown): unknown
  Record(key: unknown, value: unknown): unknown
  optional(schema: unknown): unknown
}

export function buildImplementWaveSchemas(schema: SchemaModule): { input: unknown; output: unknown } {
  const strings = schema.Array(schema.String)
  const task = schema.Struct({
    id: schema.String,
    title: schema.String,
    brief: schema.String,
    tier: schema.String,
    agentType: schema.String,
    writes: strings,
    dependsOn: strings,
    acceptance: strings,
    checks: schema.optional(strings),
  })
  const input = schema.Struct({
    baseSha: schema.optional(schema.String),
    dirtyAtBase: schema.optional(strings),
    models: schema.optional(schema.Record(schema.String, schema.String)),
    proofCommands: schema.optional(strings),
    proofStages: schema.optional(schema.Array(strings)),
    completed: strings,
    stopped: strings,
    tasks: schema.Array(task),
    proofTimeoutSeconds: schema.optional(schema.Number),
    childTimeoutSeconds: schema.optional(schema.Number),
    checkTimeoutSeconds: schema.optional(schema.Number),
    reviewTier: schema.optional(schema.String),
    maxWaveSize: schema.optional(schema.Number),
  })
  return { input, output: schema.String }
}

async function isSessionAlive(api: ImplementerApi, sessionID: string): Promise<boolean> {
  try {
    await api.session.get({ sessionID })
    return true
  } catch {
    return false
  }
}

async function setup(api: ImplementerApi): Promise<void> {
  const configPath = fileURLToPath(new URL('../rate-guard/config.json', import.meta.url))
  const limit = await loadHardLimit(configPath, console.warn)
  const semaphore = createSlotSemaphore(limit, (sessionID) => isSessionAlive(api, sessionID))
  const prompts = await readPromptTemplates(PROMPT_TEMPLATE_DIRECTORY)
  await clearProgressFiles(PROGRESS_DIRECTORY, console.warn, keepsProgressFiles(process.env))
  const { Schema } = await import('effect')
  await registerImplementWave(
    { api, semaphore, prompts, runGate, progressDirectory: PROGRESS_DIRECTORY, maxWaveSize: limit },
    buildImplementWaveSchemas(Schema as unknown as SchemaModule),
  )
}

export default { id: 'implementer', setup }
