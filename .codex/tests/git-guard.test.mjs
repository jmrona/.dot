import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { commandOf, gitRunnerIn, loadGitGuard } from '../hooks/git-guard-lib.mjs'

const MODULES_URL = new URL('../../.claude/mods/git-guard/hooks/', import.meta.url)
const HOOKS_DIR = fileURLToPath(new URL('../hooks/', import.meta.url))
const denialFor = await loadGitGuard(MODULES_URL)

function repository(branch) {
  const root = mkdtempSync(join(tmpdir(), 'codex-gg-'))
  spawnSync('git', ['init', '-q', '-b', branch], { cwd: root })
  return root
}

describe('git guard', () => {
  it('denies a push hidden behind -C', async () => {
    const reason = await denialFor('git -C /tmp/x push origin main', gitRunnerIn(repository('main')))
    assert.match(reason, /Pushes are forbidden/)
  })

  it('denies a destructive reset', async () => {
    const reason = await denialFor('git status && git reset --hard HEAD~1', gitRunnerIn(repository('main')))
    assert.match(reason, /git reset --hard/)
  })

  it('denies a commit that carries a Co-Authored-By trailer', async () => {
    const command = 'git commit -m "feat(ui): add picker" -m "Co-Authored-By: Bot <b@x>"'
    const reason = await denialFor(command, gitRunnerIn(repository('main')))
    assert.match(reason, /Co-Authored-By/)
  })

  it('denies a commit message without the ticket key of the branch', async () => {
    const reason = await denialFor('git commit -m "feat(ui): add picker"', gitRunnerIn(repository('EMBER-12-picker')))
    assert.match(reason, /Commit message breaks the format/)
  })

  it('lets a well-formed commit and ordinary commands through', async () => {
    const runGit = gitRunnerIn(repository('main'))
    assert.equal(await denialFor('git commit -m "feat(ui): add colour picker"', runGit), undefined)
    assert.equal(await denialFor('npm test && git status', runGit), undefined)
  })

  it('reads a command given as an argument list', () => {
    assert.equal(commandOf({ command: ['git', 'push'] }), 'git push')
  })
})

describe('installed hook', () => {
  function installedHook() {
    const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
    return installInto(home)
  }

  function installInto(home) {
    cpSync(HOOKS_DIR, join(home, 'hooks'), { recursive: true })
    cpSync(fileURLToPath(MODULES_URL), join(home, 'hooks', 'git-guard'), { recursive: true })
    return join(home, 'hooks', 'git-guard.mjs')
  }

  function run(hook, command, cwd) {
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd, tool_input: { command } })
    return spawnSync(process.execPath, [hook], { input, encoding: 'utf8' })
  }

  it('answers a push with a deny decision', () => {
    const result = run(installedHook(), 'git push', repository('main'))
    const output = JSON.parse(result.stdout)
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny')
  })

  it('loads the TypeScript modules under a CommonJS package.json', () => {
    const parent = mkdtempSync(join(tmpdir(), 'codex-cjs-'))
    writeFileSync(join(parent, 'package.json'), '{ "type": "commonjs" }\n')
    const result = run(installInto(join(parent, '.codex')), 'git push', repository('main'))
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, /Pushes are forbidden/)
  })

  it('prints nothing for an allowed command', () => {
    const result = run(installedHook(), 'ls -la', repository('main'))
    assert.equal(result.stdout, '')
    assert.equal(result.status, 0)
  })
})
