import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handleEvent, loadCatalogue } from './language-rules-lib.mjs'

const rulesDir = fileURLToPath(new URL('../language-rules/', import.meta.url))
const stateDir = join(tmpdir(), 'codex-language-rules')

try {
  const event = JSON.parse(readFileSync(0, 'utf8'))
  const output = handleEvent(event, { catalogue: loadCatalogue(rulesDir), stateDir })
  if (output) process.stdout.write(JSON.stringify(output))
} catch (error) {
  process.stdout.write(JSON.stringify({ systemMessage: `language-rules hook failed: ${error.message}` }))
}
