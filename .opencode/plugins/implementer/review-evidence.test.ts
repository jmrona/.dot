import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { collectReviewEvidence } from './review-evidence.ts'

function repository(t: TestContext, files: Readonly<Record<string, string | Buffer>> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'review-evidence-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  function git(...args: string[]): string {
    return execFileSync('git', args, {
      cwd: directory, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim()
  }
  function write(path: string, contents: string | Buffer): void {
    mkdirSync(join(directory, dirname(path)), { recursive: true })
    writeFileSync(join(directory, path), contents)
  }
  git('init', '-q', '--template=')
  for (const [path, contents] of Object.entries(files)) write(path, contents)
  git('add', '--all')
  git('-c', 'user.name=Evidence Test', '-c', 'user.email=evidence@example.test', 'commit', '-qm', 'Base', '--allow-empty')
  const baseSha = git('rev-parse', 'HEAD')
  return { git, write, input: { directory, baseSha, timeoutSeconds: 10 } }
}

test('preserves a staged change that the working tree undoes', async (t) => {
  const { git, write, input } = repository(t, { 'entry.txt': 'original value\n' })
  write('entry.txt', 'staged value\n')
  git('add', 'entry.txt')
  write('entry.txt', 'original value\n')

  const evidence = await collectReviewEvidence({ ...input, writes: ['entry.txt'] })

  assert.match(evidence, /### Wave base to Git index\n[\s\S]*^-original value\n\+staged value\n+### Git index to working tree\n[\s\S]*^-staged value\n\+original value$/m)
})

test('normalises scopes relative to the worktree without interpreting backslashes or pathspec magic', async (t) => {
  const literal = 'src/:(glob)a\\*.txt'
  const { write, input } = repository(t, { [literal]: 'old literal\n', 'src/alternative.txt': 'old alternative\n', 'src2/other.txt': 'old other\n' })
  write(literal, 'new literal\n')
  write('src/alternative.txt', 'wrong same directory\n')
  write('src2/other.txt', 'wrong other directory\n')

  const evidence = await collectReviewEvidence({ ...input, directory: join(input.directory, 'src'), writes: [`./src//unused/../${literal.slice(4)}`] })

  assert.match(evidence, /^\+new literal$/m)
  assert.doesNotMatch(evidence, /wrong/)
})

test('treats explicit dot as the whole worktree from a nested session directory', async (t) => {
  const { write, input } = repository(t, { 'entry.txt': 'old value\n', 'nested/keep.txt': '' })
  write('entry.txt', 'root level change\n')

  const evidence = await collectReviewEvidence({ ...input, directory: join(input.directory, 'nested'), writes: ['.'] })

  assert.match(evidence, /^\+root level change$/m)
})

test('collects no repository content for an empty writes array', async (t) => {
  const { write, input } = repository(t, { 'entry.txt': 'old value\n' })
  write('entry.txt', 'out of empty scope\n')

  const evidence = await collectReviewEvidence({ ...input, writes: [] })

  assert.doesNotMatch(evidence, /out of empty scope/)
})

test('rejects absolute, escaping and empty path declarations', async (t) => {
  const { input } = repository(t)
  for (const path of [input.directory, 'valid/../../outside', '']) {
    await assert.rejects(collectReviewEvidence({ ...input, writes: [path] }), /valid worktree-relative path/)
  }
})

test('shows only the in-scope half of a cross-boundary rename', async (t) => {
  const { git, input } = repository(t, { 'src/from.txt': 'moved contents\n' })
  git('mv', 'src/from.txt', 'outside.txt')

  const deletion = await collectReviewEvidence({ ...input, writes: ['src/'] })
  const addition = await collectReviewEvidence({ ...input, writes: ['outside.txt'] })

  assert.match(deletion, /deleted file mode[\s\S]*^-moved contents$/m)
  assert.doesNotMatch(deletion, /outside\.txt/)
  assert.match(addition, /new file mode[\s\S]*^\+moved contents$/m)
  assert.doesNotMatch(addition, /from\.txt/)
})

test('includes full additions for non-ignored untracked files with newline names', async (t) => {
  const { write, input } = repository(t, { '.gitignore': '*.ignored\n' })
  write('src/new\nlines.txt', 'first line\nsecond line\n')
  write('src/private.ignored', 'ignored contents\n')
  write('src-sibling/new.txt', 'out of scope contents\n')

  const evidence = await collectReviewEvidence({ ...input, writes: ['src'] })

  assert.match(evidence, /### Non-ignored untracked additions\n[\s\S]*new\\nlines\.txt[\s\S]*^\+first line\n\+second line$/m)
  assert.doesNotMatch(evidence, /ignored contents|out of scope contents/)
})

test('represents a new empty file as an addition', async (t) => {
  const { write, input } = repository(t)
  write('-', '')

  const evidence = await collectReviewEvidence({ ...input, writes: ['-'] })

  assert.match(evidence, /### Non-ignored untracked additions\n[\s\S]*^diff --git a\/(?:\.\/)?- b\/(?:\.\/)?-\nnew file mode 100644$/m)
})

test('represents tracked and untracked binary changes as Git binary patches', async (t) => {
  const { write, input } = repository(t, { 'old.bin': Buffer.from('\0old') })
  write('old.bin', Buffer.from('\0new'))
  write('new.bin', Buffer.from('\0untracked'))

  const evidence = await collectReviewEvidence({ ...input, writes: ['.'] })

  assert.match(evidence, /### Git index to working tree\n[\s\S]*GIT binary patch[\s\S]*### Non-ignored untracked additions\n[\s\S]*GIT binary patch/)
})

test('shows tracked and untracked symlinks without reading the targets', async (t) => {
  const { git, write, input } = repository(t)
  write('target-one', 'private first target\n')
  write('target-two', 'private second target\n')
  const link = join(input.directory, 'tracked-link')
  symlinkSync('target-one', link)
  git('add', 'tracked-link')
  rmSync(link)
  symlinkSync('target-two', link)
  symlinkSync('missing-target', join(input.directory, 'untracked-link'))

  const evidence = await collectReviewEvidence({ ...input, writes: ['tracked-link', 'untracked-link'] })

  assert.match(evidence, /### Wave base to Git index\n[\s\S]*^\+target-one$[\s\S]*### Git index to working tree\n[\s\S]*^\+target-two$[\s\S]*### Non-ignored untracked additions\n[\s\S]*^\+missing-target$/m)
  assert.doesNotMatch(evidence, /private .* target/)
})

test('shows an untracked directory symlink without reading the directory', async (t) => {
  const { input } = repository(t)
  const outside = mkdtempSync(join(tmpdir(), 'review-evidence-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  writeFileSync(join(outside, 'null'), 'PRIVATE OUTSIDE CONTENT\n')
  symlinkSync(outside, join(input.directory, 'link'))

  const evidence = await collectReviewEvidence({ ...input, writes: ['link'] })

  assert.doesNotMatch(evidence, /PRIVATE OUTSIDE CONTENT/)
  assert.match(evidence, /new file mode 120000/)
  assert.ok(evidence.includes(`+${outside}`))
})

test('rejects a scope under a symlinked parent instead of omitting the path', async (t) => {
  const { input } = repository(t)
  symlinkSync('missing-target', join(input.directory, 'linked'))

  await assert.rejects(collectReviewEvidence({ ...input, writes: ['linked/nested/secret.txt'] }), /symlinked parent "linked"/)
})

test('rejects symlinked parents inside a selected directory', async (t) => {
  const { input } = repository(t, { 'src/nested/entry.txt': 'old tracked contents\n' })
  renameSync(join(input.directory, 'src/nested'), join(input.directory, 'target'))
  symlinkSync('../target', join(input.directory, 'src/nested'))

  await assert.rejects(collectReviewEvidence({ ...input, writes: ['src'] }), /symlinked parent "src\/nested"/)
})

test('rejects a nested Git directory that has no complete untracked addition', async (t) => {
  const { input } = repository(t)
  const nested = repository(t, { 'secret.txt': 'nested repository data\n' })
  renameSync(nested.input.directory, join(input.directory, 'nested-repository'))

  await assert.rejects(collectReviewEvidence({ ...input, writes: ['.'] }), /unsupported untracked path "nested-repository\/?"/i)
})

test('does not execute repository-configured clean filters while reading worktree changes', async (t) => {
  const { input, git, write } = repository(t, { '.gitattributes': 'entry.txt filter=marker\n', 'entry.txt': 'base value\n' })
  git('config', 'filter.marker.clean', 'printf ran > filter-marker; cat')
  git('config', 'filter.marker.required', 'true')
  write('entry.txt', 'actual contents\n')

  const evidence = await collectReviewEvidence({ ...input, writes: ['entry.txt'] })

  assert.equal(existsSync(join(input.directory, 'filter-marker')), false)
  assert.match(evidence, /^\+actual contents$/m)
})

test('rejects an unresolved index path rather than supplying an incomplete patch', async (t) => {
  const { input, git } = repository(t, { 'conflict.txt': 'common contents\n' })
  const blob = git('rev-parse', 'HEAD:conflict.txt')
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: input.directory,
    input: `0 ${'0'.repeat(blob.length)}\tconflict.txt\n100644 ${blob} 1\tconflict.txt\n100644 ${blob} 2\tconflict.txt\n`,
  })

  await assert.rejects(collectReviewEvidence({ ...input, writes: ['conflict.txt'] }), /unmerged index path "conflict\.txt"/i)
})
