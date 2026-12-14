import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

import { detectManifestLanguages, languagesOfManifests } from './manifest-languages.ts'

async function project(t: TestContext, files: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'manifest-languages-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const file of files) {
    await mkdir(join(root, file, '..'), { recursive: true })
    await writeFile(join(root, file), '')
  }
  return root
}

test('maps each manifest to its language', () => {
  const languages = languagesOfManifests(['go.mod', 'composer.json', 'pyproject.toml', 'Cargo.toml', 'package.json'])

  assert.deepEqual([...languages].sort(), ['go', 'javascript', 'php', 'python', 'rust'])
})

test('treats a folder with a tsconfig as TypeScript, not JavaScript', () => {
  assert.deepEqual([...languagesOfManifests(['package.json', 'tsconfig.base.json'])], ['typescript'])
})

test('finds manifests at the root and one folder deep', async (t) => {
  const root = await project(t, ['package.json', 'api/go.mod', 'web/tsconfig.json'])

  assert.deepEqual([...(await detectManifestLanguages(root))].sort(), ['go', 'javascript', 'typescript'])
})

test('ignores dependency, build and hidden folders and deeper manifests', async (t) => {
  const root = await project(t, ['node_modules/package.json', 'vendor/composer.json', '.tool/Cargo.toml', 'a/b/go.mod'])

  assert.deepEqual([...(await detectManifestLanguages(root))], [])
})

test('returns no language for a directory that does not exist', async () => {
  assert.deepEqual([...(await detectManifestLanguages('/nonexistent/language-rules'))], [])
})
