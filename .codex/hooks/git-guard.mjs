import { readFileSync } from 'node:fs'
import { commandOf, denyOutput, gitRunnerIn, loadGitGuard } from './git-guard-lib.mjs'

try {
  const event = JSON.parse(readFileSync(0, 'utf8'))
  const denialFor = await loadGitGuard(new URL('./git-guard/', import.meta.url))
  const reason = await denialFor(commandOf(event.tool_input), gitRunnerIn(event.cwd))
  if (reason) process.stdout.write(JSON.stringify(denyOutput(reason)))
} catch (error) {
  process.stdout.write(JSON.stringify(denyOutput(`git-guard failed, so the command was not run: ${error.message}`)))
}
