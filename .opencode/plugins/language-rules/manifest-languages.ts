import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

const MANIFESTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^tsconfig(\..+)?\.json$/, 'typescript'],
  [/^package\.json$/, 'javascript'],
  [/^go\.mod$/, 'go'],
  [/^composer\.json$/, 'php'],
  [/^(pyproject\.toml|setup\.py|setup\.cfg|requirements\.txt|Pipfile)$/, 'python'],
  [/^Cargo\.toml$/, 'rust'],
]

const SKIPPED_FOLDERS = new Set(['node_modules', 'vendor', 'dist', 'build', 'target'])

export function languagesOfManifests(fileNames: readonly string[]): Set<string> {
  const languages = new Set<string>()
  for (const fileName of fileNames) {
    for (const [pattern, language] of MANIFESTS) {
      if (pattern.test(fileName)) languages.add(language)
    }
  }
  if (languages.has('typescript')) languages.delete('javascript')
  return languages
}

async function entriesOf(directory: string) {
  try {
    return await readdir(directory, { withFileTypes: true })
  } catch {
    return []
  }
}

export async function detectManifestLanguages(directory: string): Promise<Set<string>> {
  const rootEntries = await entriesOf(directory)
  const folders = rootEntries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_FOLDERS.has(entry.name))
    .map((entry) => join(directory, entry.name))
  const listings = [rootEntries, ...(await Promise.all(folders.map(entriesOf)))]
  const languages = new Set<string>()
  for (const entries of listings) {
    const fileNames = entries.filter((entry) => entry.isFile()).map((entry) => entry.name)
    for (const language of languagesOfManifests(fileNames)) languages.add(language)
  }
  return languages
}
