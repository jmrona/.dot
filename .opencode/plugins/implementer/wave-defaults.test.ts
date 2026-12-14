import assert from 'node:assert/strict'
import { test } from 'node:test'

import { needsWorkingBase, withDefaultModels, withPlaceholderBase, withWorkingBase } from './wave-defaults.ts'

const task = (tier: string) => ({ id: tier, tier })

test('maps each alias tier without a model to its openai alias', () => {
  const input = withDefaultModels({ tasks: [task('easy'), task('hard')], reviewTier: 'review' }) as { models: object }

  assert.deepEqual(input.models, { easy: 'openai/easy', hard: 'openai/hard', review: 'openai/review' })
})

test('keeps an explicit model over the alias default', () => {
  const input = withDefaultModels({ tasks: [task('hard')], models: { hard: 'openai/deep' } }) as { models: object }

  assert.deepEqual(input.models, { hard: 'openai/deep' })
})

test('leaves a tier that is not an alias without a model', () => {
  const input = withDefaultModels({ tasks: [task('standard')] }) as { models: object }

  assert.deepEqual(input.models, {})
})

test('leaves malformed input for the plan validation to report', () => {
  assert.equal(withDefaultModels('text'), 'text')
  assert.deepEqual(withDefaultModels({ models: [] }), { models: [] })
})

test('needs the working base only when baseSha or dirtyAtBase is missing', () => {
  assert.equal(needsWorkingBase({ baseSha: 'abc', dirtyAtBase: [] }), false)
  assert.equal(needsWorkingBase({ baseSha: 'abc' }), true)
  assert.equal(needsWorkingBase({ dirtyAtBase: [] }), true)
  assert.equal(needsWorkingBase(null), false)
})

test('fills only the missing base fields from the working tree', () => {
  const base = { baseSha: 'head', dirtyAtBase: ['a.ts'] }

  assert.deepEqual(withWorkingBase({ baseSha: 'given' }, base), { baseSha: 'given', dirtyAtBase: ['a.ts'] })
  assert.deepEqual(withWorkingBase({}, base), base)
  assert.deepEqual(withPlaceholderBase({}), { baseSha: '', dirtyAtBase: [] })
})

test('reads HEAD and the dirty paths of a real repository', async (t) => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { readWorkingBase } = await import('./gate.ts')
  const directory = mkdtempSync(join(tmpdir(), 'working-base-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim()
  git('init', '-q', '--template=')
  writeFileSync(join(directory, 'tracked.txt'), 'one\n')
  git('add', 'tracked.txt')
  git('-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-qm', 'Base')
  writeFileSync(join(directory, 'tracked.txt'), 'two\n')
  writeFileSync(join(directory, 'new.txt'), 'new\n')

  const base = await readWorkingBase(directory)

  assert.equal(base.baseSha, git('rev-parse', 'HEAD'))
  assert.deepEqual([...base.dirtyAtBase].sort(), ['new.txt', 'tracked.txt'])
})
