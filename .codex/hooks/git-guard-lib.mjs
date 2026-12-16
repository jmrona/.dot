import { spawnSync } from 'node:child_process'
import './ts-resolve.mjs'

const PUSH_DENIAL = 'Pushes are forbidden. Tell the user what to push.'
const TRAILER_DENIAL = 'Commit messages must not carry Co-Authored-By.'
const CO_AUTHORED_BY = /co-authored-by/i

export function gitRunnerIn(cwd) {
  return async (args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
    return { exitCode: result.status ?? 1, stdout: result.stdout ?? '' }
  }
}

export async function loadGitGuard(modulesUrl) {
  const load = (name) => import(new URL(`${name}.ts`, modulesUrl).href)
  const [text, destructive, secrets, message] = await Promise.all([
    load('command-text'),
    load('destructive-commands'),
    load('staged-secrets'),
    load('commit-message'),
  ])
  const gitPush = text.gitSubcommand('push')
  const gitCommit = text.gitSubcommand('commit')

  return async function denialFor(command, runGit) {
    const segments = text.unquotedSegmentsOf(command)
    if (segments.some((segment) => gitPush.test(segment))) return PUSH_DENIAL
    const hasTrailer = segments.some((segment) => gitCommit.test(segment)) && CO_AUTHORED_BY.test(command)
    return (
      destructive.destructiveCommandDenial(segments) ??
      (await destructive.rewrittenHistoryDenial(runGit, segments)) ??
      (await secrets.stagedSecretsDenial(runGit, command)) ??
      (await message.commitMessageDenial(runGit, command)) ??
      (hasTrailer ? TRAILER_DENIAL : undefined)
    )
  }
}

export function commandOf(toolInput) {
  const command = toolInput?.command
  return Array.isArray(command) ? command.join(' ') : String(command ?? '')
}

export function denyOutput(reason) {
  return {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }
}
