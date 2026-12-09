import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const root = new URL('../', import.meta.url)

function read(path) {
  return readFileSync(new URL(path, root), 'utf8')
}

function section(text, heading) {
  const start = text.indexOf(heading)
  if (start < 0) return ''
  const level = heading.match(/^#+/)[0].length
  const rest = text.slice(start + heading.length)
  const next = rest.search(new RegExp(`^#{1,${level}} `, 'm'))
  return next < 0 ? text.slice(start) : text.slice(start, start + heading.length + next)
}

const development = () => read('skills/subagent-driven-development/SKILL.md')

test('development skill no longer describes a per-task pipeline', () => {
  assert.doesNotMatch(development(), /per-task pipeline/i, 'the pipeline is per wave')
})

test('development skill no longer runs tasks one at a time', () => {
  assert.doesNotMatch(development(), /one at a time/i, 'waves replace one-at-a-time execution')
})

test('development skill names the BLOCKED_BY_SIBLING status', () => {
  assert.match(development(), /BLOCKED_BY_SIBLING/, 'status handling covers sibling blocks')
})

test('development skill records the wave base from porcelain status and file hashes', () => {
  assert.match(development(), /git status --porcelain -uall/, 'wave base lists dirty and untracked paths')
  assert.match(development(), /hash-object/, 'wave base hashes already-dirty paths')
})

test('development skill offers the commit all tasks option at the wave checkpoint', () => {
  assert.match(development(), /"Commit all tasks"/, 'one question per wave')
})

test('development skill allows independent wave width without changing hard slots', () => {
  const skill = development()
  assert.match(skill, /`maxWaveSize`[^.\n]*1 to 10/i)
  assert.match(skill, /omit[^.\n]*setup[^.\n]*hard limit/i)
  assert.match(skill, /independent[^.\n]*checks[^.\n]*share/i)
  assert.match(skill, /hard[^.\n]*slots[^.\n]*unchanged/i)
  assert.doesNotMatch(skill, /at most as many (?:implementers|tasks) as the hard subagent limit/i)
  assert.match(skill, /tool only supports `proofCommands`[^.\n]*serial/i)
  assert.match(skill, /tool is not available[^.\n]*Per-Wave Pipeline/i)
  assert.match(skill, /Run one task per wave, in plan order/i)
})

test('wave documentation describes history timings and unsafe cleanup', () => {
  for (const path of ['plugins/implementer/README.md', 'skills/subagent-driven-development/SKILL.md']) {
    const text = read(path)
    assert.ok(text.includes('priorTddEvidence'), `${path} names prior TDD evidence`)
    assert.ok(text.includes('timings'), `${path} names wave timings`)
    assert.ok(text.includes('shell-cleanup-unconfirmed'), `${path} names unsafe cleanup`)
    assert.ok(/serialisation limit/i.test(text), `${path} explains overly deep latest evidence`)
    assert.ok(/confirmed cleanup/i.test(text), `${path} limits timeout retries`)
  }
  assert.ok(/`maxWaveSize`/.test(read('plugins/rate-guard/README.md')))
})

test('development skill handles unsafe cleanup before the ordinary HEAD check', () => {
  const running = section(development(), '## Running a Wave with implement_wave')
  const afterCall = running.slice(running.indexOf('Because the proof commands run'))
  const unsafe = afterCall.indexOf("reason: 'shell-cleanup-unconfirmed'")
  const headCheck = afterCall.indexOf('git rev-parse HEAD')

  assert.ok(unsafe >= 0, 'the after-call procedure must handle unsafe cleanup')
  assert.ok(headCheck > unsafe, 'unsafe cleanup must precede the ordinary HEAD check')
  const unsafeProcedure = afterCall.slice(unsafe, headCheck)
  assert.match(unsafeProcedure, /stop[^.]*report[^.]*shell-cleanup-unconfirmed/i)
  assert.match(unsafeProcedure, /do not run[^.]*tools[^.]*commit/i)
  assert.match(unsafeProcedure, /cancellation[^.]*HEAD movement[^.]*separately/i)
  assert.match(unsafeProcedure, /if the result does not have reason[^.]*shell-cleanup-unconfirmed/i)
  assert.match(afterCall.slice(headCheck), /if they differ[^.]*stop[^.]*tell the user/i)
})

test('development skill stops possible child writers before the ordinary HEAD check until there is positive evidence', () => {
  const running = section(development(), '## Running a Wave with implement_wave')
  const afterCall = running.slice(running.indexOf('After every call'))
  const headCheck = afterCall.indexOf('git rev-parse HEAD')
  assert.ok(headCheck >= 0, 'the ordinary HEAD check exists')
  const beforeHead = afterCall.slice(0, headCheck)

  assert.match(beforeHead, /child-cleanup-unconfirmed[^.]*stop/i)
  const hardStop = /^If the result is `aborted` with `reason: 'child-cleanup-unconfirmed'`, stop this delivery before the ordinary HEAD check\.$/m
  assert.match(beforeHead, hardStop)
  assert.doesNotMatch(beforeHead.replace('`, stop this delivery', '`, do not stop this delivery'), hardStop)
  assert.match(beforeHead, /phase-drain-unconfirmed[^.]*interruptedPhase/i)
  assert.match(beforeHead, /`implement`[^.]*`correct`[^.]*`prompt`[^.]*`wait`/i)
  assert.match(beforeHead, /unknown[^.]*may still be writing/i)
  assert.match(beforeHead, /do not[^.]*another wave[^.]*alternate Gate[^.]*tests[^.]*commit[^.]*same tree/i)
  assert.match(beforeHead, /post-acceptance `session\.wait` confirms idle, reliable evidence shows no prompt was sent, or unequivocal exact session absence/i)
  assert.match(beforeHead, /^If shell cleanup is uncertain or a child may still write, do not launch another wave, an alternate Gate, tests or commit in the same tree while unsafe\. Resume only after a post-acceptance `session\.wait` confirms idle, reliable evidence shows no prompt was sent, or unequivocal exact session absence is established for each possible child writer\./m)
  assert.match(beforeHead, /If evidence is unknown, do not resume automatically\./)
  assert.match(beforeHead, /timeout[^.]*`DONE`[^.]*not[^.]*proof/i)
  assert.match(beforeHead, /no[^.]*cross-session[^.]*lock/i)
})

test('development skill warns against manually launching another wave in an unsafe tree', () => {
  const running = section(development(), '## Running a Wave with implement_wave')
  const afterCall = running.slice(running.indexOf('After every call'))
  const headCheck = afterCall.indexOf('git rev-parse HEAD')
  assert.ok(headCheck >= 0, 'the ordinary HEAD check exists')
  const beforeHead = afterCall.slice(0, headCheck)

  assert.match(beforeHead, /^The plugin has no cross-session or manual tree lock\. Warn the user not to launch another wave manually in that tree while it is unsafe\./m)
})

test('development skill scans every result for possible writers before allowing the HEAD check', () => {
  const running = section(development(), '## Running a Wave with implement_wave')
  const afterCall = running.slice(running.indexOf('After every call'))
  const headCheck = afterCall.indexOf('git rev-parse HEAD')
  assert.ok(headCheck >= 0, 'the ordinary HEAD check exists')
  const beforeHead = afterCall.slice(0, headCheck)

  assert.match(beforeHead, /^Inspect every task with `reason: 'phase-drain-unconfirmed'` and its `interruptedPhase` regardless of the wave result or abort reason\./m)
  assert.match(beforeHead, /including `cancelled`/i)
  const phaseDrain = beforeHead.split('\n').find((line) => line.startsWith('Inspect every task with'))
  assert.match(phaseDrain, /If a child may still write, stop this delivery before the ordinary HEAD check until reliable evidence rules out a writer\./)
  assert.match(beforeHead, /if the result does not have reason `shell-cleanup-unconfirmed` and no child can still write, compare `$/i)
})

test('development skill scans terminal child failures for possible writers before the ordinary HEAD check', () => {
  const running = section(development(), '## Running a Wave with implement_wave')
  const afterCall = running.slice(running.indexOf('After every call'))
  const headCheck = afterCall.indexOf('git rev-parse HEAD')
  assert.ok(headCheck >= 0, 'the ordinary HEAD check exists')
  const beforeHead = afterCall.slice(0, headCheck)

  assert.match(beforeHead, /^Inspect every task for a possible child writer regardless of task or wave result, including non-hard children\./m)
  assert.match(beforeHead, /^Inspect every task with a terminal `child-timeout`, `cancelled` or `session-error:` result regardless of wave status, including `completed` with blocked tasks\./m)
  const terminal = beforeHead.split('\n').find((line) => line.startsWith('Inspect every task with a terminal'))
  assert.match(terminal, /A non-hard child can still write after a terminal result, even without `interruptedPhase`\./)
  assert.match(terminal, /An interrupt acknowledgement is not idle proof\./)
  assert.match(terminal, /Treat a transport failure that cannot rule out a writer as a possible writer\./)
  assert.match(terminal, /This includes a transport failure of the tool call itself\./)
  assert.match(terminal, /If a child may still write, stop this delivery before the ordinary HEAD check until reliable evidence rules out a writer\./)
})

test('development skill refreshes Gate after a possible writer stops', () => {
  const running = section(development(), '## Running a Wave with implement_wave')
  const afterCall = running.slice(running.indexOf('After every call'))
  const headCheck = afterCall.indexOf('git rev-parse HEAD')
  assert.ok(headCheck >= 0, 'the ordinary HEAD check exists')
  const beforeHead = afterCall.slice(0, headCheck)

  assert.match(beforeHead, /If Gate ran during possible child writes, rerun the full wave Gate after cleanup before checkpoint, commit or retry\./)
  assert.match(beforeHead, /Rerun all selected proofs, HEAD and changed-path attribution\./)
  assert.doesNotMatch(beforeHead, /Skip this rerun only if reliable evidence establishes that no relevant files changed after Gate\./)
  assert.match(beforeHead, /Re-review any task whose reviewed files may have changed since review unless reliable evidence rules out a change\./)
  assert.doesNotMatch(read('plugins/implementer/README.md'), /unless reliable evidence establishes that no relevant files changed after Gate\./)
})

test('wave policy requires a fresh Gate when its earlier execution cannot be ruled out', () => {
  const running = section(development(), '## Running a Wave with implement_wave')
  const afterCall = running.slice(running.indexOf('After every call'))
  const headCheck = afterCall.indexOf('git rev-parse HEAD')
  assert.ok(headCheck >= 0, 'the ordinary HEAD check exists')
  const beforeHead = afterCall.slice(0, headCheck)
  const instruction = /If Gate ran during possible child writes, rerun the full wave Gate after cleanup before checkpoint, commit or retry\. A missing Gate result is not evidence that Gate did not run\. If it cannot be ruled out that Gate ran during possible child writes, apply the same requirement\./

  assert.ok(instruction.test(beforeHead), 'the development skill treats an unknown Gate outcome as potentially stale')
  assert.ok(instruction.test(read('plugins/implementer/README.md')), 'the implementer README treats an unknown Gate outcome as potentially stale')
})

test('development skill keeps the delivery stopped if authorised re-review is unavailable', () => {
  const running = section(development(), '## Running a Wave with implement_wave')
  const afterCall = running.slice(running.indexOf('After every call'))
  const headCheck = afterCall.indexOf('git rev-parse HEAD')
  assert.ok(headCheck >= 0, 'the ordinary HEAD check exists')
  const beforeHead = afterCall.slice(0, headCheck)

  assert.match(beforeHead, /If re-review is required, keep this delivery stopped\./)
  assert.match(beforeHead, /The tool owns reviews for its wave, so do not dispatch reviewers yourself\./)
  assert.match(beforeHead, /Do not run a fresh Gate, checkpoint, commit or retry without an authorised recovery path that provides fresh review before a fresh Gate\./)
  assert.match(beforeHead, /If no authorised path can rerun this wave's Gate, keep this delivery stopped\./)
  assert.match(read('plugins/implementer/README.md'), /If re-review is required, keep the delivery stopped unless an authorised recovery path provides fresh review before a fresh Gate\./)
})

test('development skill requires dispatch cessation and cleanup after an ambiguous tool transport failure', () => {
  const running = section(development(), '## Running a Wave with implement_wave')
  const afterCall = running.slice(running.indexOf('After every call'))
  const headCheck = afterCall.indexOf('git rev-parse HEAD')
  assert.ok(headCheck >= 0, 'the ordinary HEAD check exists')
  const beforeHead = afterCall.slice(0, headCheck)

  assert.match(beforeHead, /If a tool transport failure can leave the original invocation running, stop before the ordinary HEAD check\./)
  assert.match(beforeHead, /Before resuming, obtain reliable evidence that the original invocation cannot start more work\./)
  assert.match(beforeHead, /Establish cleanup for all work it started, including every possible child writer and shell\./)
  assert.match(beforeHead, /Until both proofs are established, do not launch another wave, an alternate Gate, tests or commit in the same tree\./)
  assert.match(beforeHead, /If either proof is unknown, do not resume automatically\./)
})

test('wave policy stops on ordinary tool errors without usable task results until writers are ruled out', () => {
  const running = section(development(), '## Running a Wave with implement_wave')
  const afterCall = running.slice(running.indexOf('After every call'))
  const headCheck = afterCall.indexOf('git rev-parse HEAD')
  assert.ok(headCheck >= 0, 'the ordinary HEAD check exists')
  const beforeHead = afterCall.slice(0, headCheck)
  const instruction = /If an invocation returns no usable task results, including after an ordinary tool error, treat any unruled-out writer as possible\. Stop before the ordinary HEAD check or retry until reliable cleanup evidence rules out every possible writer\./

  assert.match(beforeHead, instruction)
  assert.match(read('plugins/implementer/README.md'), instruction)
})

test('development skill does not retry a blocked task while its child may still write', () => {
  const running = section(development(), '## Running a Wave with implement_wave')
  const blocked = running.split('\n').find((line) => line.startsWith('- `blocked` task:'))
  assert.ok(blocked, 'the blocked-task instruction exists')
  assert.match(blocked, /if the task may still have a writing child, do not retry it until positive evidence rules out a writer/i)
  assert.doesNotMatch(blocked, /no live agent exists/i)
})

test('implementer README limits remaining-task retries to completed waves', () => {
  const limits = section(read('plugins/implementer/README.md'), '## Known limits')
  assert.match(limits, /after a `completed` wave, call the tool again for the `remaining` tasks/i)
  assert.doesNotMatch(limits, /^- Call the tool again for the `remaining` tasks/m)
})

test('remaining-task retries wait until possible writers are ruled out', () => {
  const running = section(development(), '## Running a Wave with implement_wave')
  const limits = section(read('plugins/implementer/README.md'), '## Known limits')

  assert.match(running, /After any `completed` result, once the safety check above rules out a writer, call the tool again for the tasks in `remaining`/)
  assert.match(limits, /After a `completed` wave, call the tool again for the `remaining` tasks only after the safety check rules out a writer\./)
})

test('development skill requires each task to declare writes', () => {
  assert.match(development(), /declares? `writes`/i, 'writes drive disjointness checks')
})

test('development skill commits each task limited to its own paths', () => {
  assert.match(development(), /git commit -m "<subject>" -- <paths>/, 'commit is limited to task paths')
  assert.match(development(), /git add -A -- <paths>/, 'staging is limited to task paths')
})

test('development skill forbids bypassing commit hooks', () => {
  assert.match(development(), /never[^.\n]*--no-verify/i, 'hooks always run')
})

test('development skill sends an unsure task to complex-worker', () => {
  assert.match(development(), /unsure[^.\n]*`complex-worker`/i, 'unsure means complex-worker')
})

test('development skill has a wave formation section under task decomposition', () => {
  assert.match(development(), /^### Wave Formation$/m, 'Task 2 references this heading')
})

test('development skill has per-wave pipeline and wave gate sections', () => {
  assert.match(development(), /^## Per-Wave Pipeline$/m, 'pipeline heading')
  assert.match(development(), /^## Wave Gate$/m, 'gate heading')
})

test('development skill runs waves of one in projects without git', () => {
  assert.match(development(), /non-git[^.\n]*waves of one/i, 'no-git projects stay sequential')
})

test('wave gate lists touched paths including deletions', () => {
  const gate = section(development(), '## Wave Gate')
  assert.match(gate, /git diff --name-only/, 'gate states its own touched-list command')
  assert.doesNotMatch(gate, /--diff-filter=d/, 'deletions stay visible')
})

test('development skill dispatches a harder-than-expected task again to complex-worker as a new child', () => {
  assert.match(development(), /new child[^.\n]*same wave/i, 'sessionID cannot change role')
})

test('wave checkpoint offers the adjust first option', () => {
  assert.match(section(development(), '## User Checkpoint'), /"Adjust first"/, 'the user can ask for changes before committing')
})

test('wave checkpoint offers the skip commit option', () => {
  assert.match(section(development(), '## User Checkpoint'), /"Skip commit"/, 'the user can defer the commit')
})

test('touched list counts a base-dirty or base-untracked path only when its hash changed', () => {
  const gate = section(development(), '## Wave Gate')
  assert.match(
    gate,
    /already dirty or untracked at the wave base counts as touched only if its `git hash-object` differs/,
    'paths unchanged since the base are not attributed to tasks',
  )
})

test('blocked by sibling task is parked until gate step 1', () => {
  const pipeline = section(development(), '## Per-Wave Pipeline')
  assert.match(pipeline, /Park a task in `BLOCKED_BY_SIBLING`/, 'the gate cannot wait on a parked task')
  assert.match(pipeline, /BLOCKED_BY_SIBLING[^\n]*gate step 1/i, 'gate step 1 resolves the parked task')
})

test('blocked by sibling re-run is reviewed before the gate continues', () => {
  const gate = section(development(), '## Wave Gate')
  assert.match(gate, /re-run child goes through the review step before the gate continues at step 2/, 'the re-run child is reviewed')
  assert.match(gate, /second `BLOCKED_BY_SIBLING` becomes an ordinary `BLOCKED`/, 'no endless sibling loop')
})

test('failures owned by a stopped task do not block the commits of passing tasks', () => {
  assert.match(
    development(),
    /stopped task is reported[^\n]*not fixed[^\n]*\n?[^\n]*does not block the commits of the passing tasks/,
    'passing tasks still commit',
  )
  assert.match(section(development(), '## User Checkpoint'), /checks stay red until the stopped task is resolved/, 'the checkpoint states the red checks')
})

test('every status-aware prompt names BLOCKED_BY_SIBLING', () => {
  for (const path of [
    'skills/subagent-driven-development/SKILL.md',
    'skills/subagent-driven-development/implementer-prompt.md',
    'skills/fast-path-implementation/SKILL.md',
  ]) {
    assert.match(read(path), /BLOCKED_BY_SIBLING/, path)
  }
})

test('gate step 6 excludes a task the user stopped and points to step 9', () => {
  const step = section(development(), '## Wave Gate').split('\n').find((line) => line.startsWith('6. ')) ?? ''
  assert.match(step, /stopped task[^\n]*step 9/, 'a stopped task is never continued')
})

test('checkpoint also runs when the gate reports only failures owned by a stopped task', () => {
  const checkpoint = section(development(), '## User Checkpoint')
  assert.match(checkpoint, /only failures owned by a stopped task/, 'the checkpoint is reachable with red checks')
})

test('gate step 1 also runs when every remaining task is parked', () => {
  const gate = section(development(), '## Wave Gate')
  assert.match(gate, /once every task that is not parked has a reviewer `\[PASS\]` or is a stopped task/, 'two parked tasks cannot deadlock the gate')
  assert.match(gate, /also runs when every remaining task is parked/, 'mutual blocks reach the gate')
})

test('checkpoint asks the commit question under auto-commit when a stopped task leaves the checks red', () => {
  const checkpoint = section(development(), '## User Checkpoint')
  assert.match(checkpoint, /\*\*MUST\*\* ask the commit question even under auto-commit/, 'red checks never commit silently')
})

test('a failure traced to the files of a stopped task goes to gate step 9', () => {
  assert.match(section(development(), '## Wave Gate'), /traced to a stopped task's files to step 9/, 'step 7 does not claim it')
})

test('commit preference states that auto-commit still asks when a stopped task leaves the checks red', () => {
  const preference = section(development(), '## Commit Preference')
  assert.match(preference, /not asked whether to commit, unless a stopped task leaves the checks red/, 'the option text carries the exception')
  assert.match(preference, /skips the commit question unless a stopped task leaves the checks red/, 'the closing paragraph carries the exception')
})
