import type { WorkingBase } from './gate.ts'

export const MODEL_ALIAS_TIERS: readonly string[] = ['routine', 'easy', 'lead', 'hard', 'review', 'deep']

type UnknownRecord = Readonly<Record<string, unknown>>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function tiersNamed(input: UnknownRecord): string[] {
  const tasks = Array.isArray(input.tasks) ? input.tasks : []
  const tiers = tasks.filter(isRecord).map((task) => task.tier)
  return [...tiers, input.reviewTier].filter((tier): tier is string => typeof tier === 'string')
}

export function withDefaultModels(input: unknown): unknown {
  if (!isRecord(input)) return input
  if (input.models !== undefined && !isRecord(input.models)) return input
  const models: Record<string, unknown> = { ...(input.models ?? {}) }
  for (const tier of tiersNamed(input)) {
    if (models[tier] === undefined && MODEL_ALIAS_TIERS.includes(tier)) models[tier] = `openai/${tier}`
  }
  return { ...input, models }
}

export function needsWorkingBase(input: unknown): boolean {
  return isRecord(input) && (input.baseSha === undefined || input.dirtyAtBase === undefined)
}

export function withPlaceholderBase(input: unknown): unknown {
  if (!isRecord(input)) return input
  return { ...input, baseSha: input.baseSha ?? '', dirtyAtBase: input.dirtyAtBase ?? [] }
}

export function withWorkingBase(input: unknown, base: WorkingBase): unknown {
  if (!isRecord(input)) return input
  return { ...input, baseSha: input.baseSha ?? base.baseSha, dirtyAtBase: input.dirtyAtBase ?? base.dirtyAtBase }
}
