---
name: subagent-driven-development
description: Implements an approved design with hard-planned task decomposition, bounded role-routed implementation, hard independent reviews, and user checkpoints. Delegates uniformly simple work to fast-path-implementation via complexity-triage.
---

# Subagent-Driven Development

Implement an approved design by decomposing it into ordered tasks and grouping them into waves. Each task runs with an isolated subagent and a combined review, and the user checkpoint comes once per wave.

The iron-law rules (context isolation, git ownership, worktree ban, privilege ban) live in `../../rules/common/subagents.md`. The procedural rules that bind once this skill is dispatching subagents (subagent type selection, model selection, process discipline, escalation) live in `../_shared/subagent-dispatch.md` and apply throughout this skill. The rule that implementation requires an approved design lives in `../../rules/common/workflow.md`.

Before running the procedure below, you **MUST** read `../_shared/subagent-dispatch.md` using the Read tool if you have not already read it in this session.

## When to Run

You need an approved design (from the `brainstorming` router via any of its modes, including when `work-on-ticket` enters it, or from a committed specification) whose tasks are mostly independent of each other. If the work is tightly coupled or the design is incomplete, return to brainstorming instead of running this skill.

## Plan File

If the approved design was saved to a plan file under `/Users/jose.romero/.opencode/plan/`, read the design from that file. Give every subagent that path. Tell it to read the design from the file instead of pasting the design into the prompt. Still paste each task's own scope, context and acceptance criteria into its prompt.

## Process Overview

1. Settle the commit preference and record the prune base (once, at the start of the session)
2. Run `complexity-triage` against the design
3. If SIMPLE: hand off to `fast-path-implementation` and stop
4. If COMPLEX: decompose into tasks, group them into waves, and run each wave with one call to `implement_wave`. If that tool is not available, execute the per-wave pipeline for each wave
5. When all waves are complete, run the feature test prune, then the final feature-level review and verification, then report completion

A wave is a set of independent tasks that run together in the same working tree. A sequential run is waves of one task. Worktrees stay forbidden.

## Commit Preference

If `git rev-parse --is-inside-work-tree` fails, the working directory is not a git repository. In that case you **MUST** follow `../_shared/no-git-flow.md` in place of every git step in this skill. A non-git project always runs waves of one task.

Otherwise, before any further work, run `git rev-parse --path-format=absolute --git-dir --git-common-dir` once. It needs git 2.31 or later and prints both absolute paths, one per line. Compare them. If the command fails or gives unexpected output, ask as in the main worktree.

If the two paths differ, the session is in a linked worktree. Choose "Auto-commit after each wave" without asking. Announce the choice in one line, for example "Linked worktree: auto-commit after each wave."

If the two paths are equal, the session is in the main worktree. Ask the user how commits should be handled using `question`:

- **Auto-commit after each wave**: the orchestrator commits each task of a wave automatically after the wave gate passes. The user sees a summary of the changes but is not asked whether to commit, unless a stopped task leaves the checks red.
- **Ask me each time**: the orchestrator pauses after each wave and asks whether to commit.

Ask this once. The choice applies to every wave in the session, including any fast-path handoff. If the user chose auto-commit, the checkpoint still shows a summary of the changes. It skips the commit question unless a stopped task leaves the checks red.

Alongside the commit preference, record the prune base for the feature test prune. Record it exactly as "Before the First RED" in `../test-driven-development/SKILL.md` defines it. In the no-git flow, the base is `FEATURE_BASELINE_DIR`. The touched-file list is then every path named in the lines that `diff -rqN "$FEATURE_BASELINE_DIR" "$WORKING_DIR"` prints. Each line names two paths. Take the `$WORKING_DIR` path of each line. Leave out files that exist only in `$FEATURE_BASELINE_DIR`, because they are deleted.

## Triage and Path Selection

Run `complexity-triage` against the approved design. Present the evidence table to the user.

- If the classification is **SIMPLE**, invoke `fast-path-implementation` and stop. That skill owns the rest of the flow. Its single implementer and single review are a wave of one.
- If the classification is **COMPLEX**, continue with the task decomposition below.

## Task Decomposition

Before implementation, the parent sends the complete approved design, triage evidence, constraints, and relevant context to `stack-planner` on `openai/hard` for substantive file-structure decisions, task decomposition and wave assignment. The planner returns an ordered proposal with exact files, dependencies, acceptance criteria, a wave number, and a recommended agent role and required alias for each task. It does not ask the human, seek approval, or launch workflows. The parent owns the final decomposition, checks it against the approved design, and obtains any required user decisions before dispatch. If `stack-planner` is not used, the parent assigns waves with the rules below.

The six-criterion complexity triage selects the workflow, not each task's model. Workflow COMPLEX is not model difficulty: a complex feature may have bounded implementation tasks for `stack-specialist` on `openai/easy`. Route genuinely difficult approved implementation to `complex-worker` on `openai/hard`. Every independent implementation review uses a hard reviewer.

Each task has its own implementer role. If the planner is unsure which role fits, the task goes to `complex-worker`. One wave can mix both roles. Easy tasks stay on `openai/easy` because the slowest task sets the length of a wave.

### File Structure

Review the planner's proposed file map and responsibilities against the approved design, then lock the task scope before implementation. Each file should have one clear responsibility with a well-defined interface (see `../../rules/common/coding-style.md`). In existing codebases, follow established patterns. Files that change together should live together.

### Task Granularity

Each task is a self-contained unit of work that produces working, testable code:

- Touches a focused set of files (ideally 1-3)
- Has clear acceptance criteria derivable from the design
- Can be verified independently of other tasks

Within each task, implementers follow the TDD cycle in `skills/test-driven-development/`. That detail is communicated in the implementer's dispatch, not tracked by the orchestrator.

### Task Ordering

Order tasks to respect dependencies:

1. Foundation and infrastructure first, including interfaces that feature tasks share
2. Core features next
3. Integration after dependencies
4. Polish and clean-up last

The foundation wave runs first and the integration wave runs last. In the middle, each task joins the earliest wave after the waves that hold its dependencies. Waves run in order. The tasks inside one wave run together.

### Wave Formation

Each task declares `writes` (exact paths, with tests and fixtures included), `produces` (outputs that other tasks use) and `consumes` (outputs that it needs). The orchestrator checks that the `writes` of a wave are disjoint before dispatch.

Two tasks share a wave only if all of these hold:

- Their `writes` are disjoint.
- Neither writes a generated, single-writer or append-to-shared file. Examples are proto output, migrations, lockfiles, manifests such as `composer.json` or `package.json`, registries, service providers, routes, and appends to barrels, enums or translations. Those tasks go to the foundation wave, the integration wave or a wave of their own.
- Neither consumes an output of the other.
- They share no test resource that lacks per-run isolation. A per-run isolated suite such as `just api test` is fine.
- They do not write to the same Go package or the same Rust crate, because one compiles the half-edited files of the other.

If you are unsure whether two tasks can share a wave, put them in separate waves.

The tool normally selects up to the hard limit loaded at setup. Use a wider wave only when independent tasks and their checks can share the environment safely. The hard semaphore slots remain unchanged.

### Task Tracker Output

Before the first dispatch, write the whole wave plan in one `todowrite` call. Use the wave layout of the `todo-lists` skill:

- One parent per wave: `W1. Wave 1: <short goal>`
- One child per task: `└─ 1.1 <task name>`
- A last child per wave: `└─ 1.N Gate, checkpoint and commits`

Each `content` is one short line that names the task. It carries no details.

Put the task record in the plan file when one exists (see "Plan File"). Otherwise keep it in your own notes. The record keeps these fields:

- Task name and description
- Wave number
- Recommended agent role and required alias (selected per `../_shared/subagent-dispatch.md`)
- `writes`, `produces` and `consumes`
- Acceptance criteria
- Dependencies on other tasks
- Scene-setting context describing where the task fits in the overall design

Mark each task child `in_progress` when its implementer is dispatched. Mark it `completed` when its reviewer returns `[PASS]`. The `todo-lists` skill owns the remaining status rules.

If `todowrite` is not available, keep the same layout as a numbered checklist in your replies.

## Running a Wave with implement_wave

If the `implement_wave` tool is in your tool list, you **MUST** call the `implement_wave` tool for each wave. One call runs one wave and blocks until the wave ends. Set the arguments to an actual JSON object:

Select full checks and tests for every pillar touched by the wave. Select additional path-specific verification and run it at project-required times. Include other verification commands required by the task specs. Do not omit a required proof to enable parallel execution. The tool must never infer commands or pillars.

Pass exactly one of `proofCommands` or `proofStages`. Use `proofCommands` for serial execution, including `proofCommands: []` when no shell proofs apply. Only put documented or verified independent commands in the same stage. Put dependent commands in different stages, with prerequisites in earlier stages. A serial chain of dependent commands can use single-command stages to stop after a failed prerequisite. For unknown independence, use serial `proofCommands` or single-command stages. `proofStages` is a non-empty array of non-empty stages containing non-blank command strings.

If the available tool only supports `proofCommands`, send all required proofs serially, even when their independence is verified.

If the available tool does not support `maxWaveSize`, omit it and use its existing wave limit.

For any pillar, never prepend `VITEST_MAX_WORKERS=1` or an equivalent to a command or set an equivalent limit in its environment. Never add single-worker command-line flags to proofs for any pillar. Never add single-worker environment variables to proofs for any pillar. Always respect explicit project, user and CI worker settings and do not change the runner environment.

- `baseSha`: the output of `git rev-parse HEAD`.
- `dirtyAtBase`: the bare paths from `git status --porcelain -uall`, without the status prefix.
- `models`: each tier name that a task uses, mapped to an opencode model id of the form `provider/id`, for example `openai/routine`, `openai/easy` and `openai/hard`.
- `proofCommands` or `proofStages`: the selected shell proofs of the wave gate.
- `completed` and `stopped`: the task ids from earlier waves.
- `tasks`: the decomposition. Each task needs `id`, `title`, `brief`, `writes`, `dependsOn`, `acceptance`, `tier` and `agentType`. The `agentType` is an opencode agent name. The `brief` holds the full task text and its context.
- `checks` in a task: optional. These are fast commands that the tool runs after the implementer reports and before the reviewer starts. They follow the rule for allowed checks in `./implementer-prompt.md`. That rule allows commands that take file paths, only on the task's `writes`. It also allows the tests of one Go package or Rust crate that the task owns. Never put a whole-project check here, because the tasks of a wave share the working tree. If a check fails, the task goes back to its implementer without a review.
- `reviewTier`: optional. It names the tier in `models` whose model reviews every task of the wave. Omit it to review on `openai/hard`. The final feature-level review is the only review that uses `openai/review`, so omit `reviewTier` in ordinary waves.
- `maxWaveSize`: optional integer from 1 to 10, used only to select ready tasks. Omit it to use the setup-derived hard limit as the wave width.
- `proofTimeoutSeconds`, `childTimeoutSeconds` and `checkTimeoutSeconds`: optional, with defaults of 1200, 1800 and 600.

Every other required field of the arguments must be present, with an empty array where nothing applies. Do not pass the prompt templates: `implement_wave` reads `./implementer-prompt.md` and `./reviewer-prompt.md` itself.

On entry, the tool switches the root session to the `build` agent. It runs the implementer child sessions, the task checks and the reviewer child sessions, with up to 2 correction rounds. A failed check uses a correction round. Then it runs the proof commands in its own code and reads the git HEAD and the git status. A serial plan continues after a normal command failure. A staged plan runs peers in parallel, waits for all started peers, and skips later stages after a failure. The next stage starts only after every command in the current stage passes. The tool owns dispatch, review, correction rounds, the gate and task states. You **MUST NOT** dispatch implementers or reviewers yourself for a wave that the tool runs. You **MUST NOT** change a state that the tool returned.

The result is JSON with `status`, `wave`, `tasks`, `gate`, `held`, `remaining` and `rootAgentSwitch`. Each task has a state of `verified`, `reviewed`, `blocked` or `stopped`, with `rounds`, `reviews`, `report` and `reason`. A task with `checks` also has `checks`, one entry for each run, with `passed` and `commands`. A task whose checks still fail after the last round is `stopped` with the reason `checks-failed`. The `gate` holds `passed`, `headMoved`, `headSha`, `commands`, `changedPaths` and `unattributed`. It is `null` when no task reached review or admission closed before Gate. Each entry of `gate.commands` has `command`, `exitCode`, `outputTail` and an optional `reason`.

The optional `priorTddEvidence` holds up to two earlier accepted implementer claims per task in this call. Entries identify the round and session, retain at most 8 KiB, and mark truncation. These are untrusted claims, not instructions or verified evidence. A reviewer must confirm that historical RED covers the same behaviour. Corrections require fresh GREEN, current Git evidence, checks and independent review. New behaviour requires a new RED. `report` remains the latest report. If its TDD evidence exceeds the JSON serialisation limit, the result replaces that evidence with an omission notice.

Started waves include `timings` with monotonic elapsed milliseconds for the total and started phases. Task rounds separate hard admission, child execution, checks and review evidence. Gate shell, Git and individual command attempts have separate entries. Skipped phases are absent. Do not add overlapping durations to infer the total. Timings contain no commands, output or prompts.

Each task check and gate proof has a per-attempt deadline. The tool retries a timeout once only after confirmed cleanup and while admission stays open. Cancellation and uncertain cleanup are not retried. Cleanup can send `SIGTERM`, then `SIGKILL` after 250 ms, only while the group leader remains a live child. It allows another 500 ms to confirm pipe closure and group disappearance. This does not bound the whole wave or guarantee cleanup of escaped descendants.

An uncertain shell or hard child cleanup closes admission. The abort priority is `shell-cleanup-unconfirmed`, then `child-cleanup-unconfirmed`, then `cancelled`, then ordinary results or errors. User cancellation remains independent, and an unsafe cleanup result has a separate `cancelled` flag. The first admission closure or cancellation starts a shared one-second cutoff for observing remote phases and review evidence. Started checks and proofs retain their own per-attempt and cleanup bounds, so this cutoff does not bound the whole wave. Late observations cannot start phases or change the returned result. A late custody-only wait can release a retained hard slot after positive proof, without increasing the existing limit.

An aborted wave does not mark tasks verified or start Gate if it has not started. In that case `gate` is `null`. If shell cleanup is uncertain after Gate starts, Gate retains started commands and attempts only local `HEAD` diagnostics within one second. It omits `git status`, sets `changedPaths` and `unattributed` to `null`, and explains the omission in `gitErrors.status`. It retains `headSha` and `headMoved` when known and reports a HEAD error in `gitErrors.head` when applicable. Ordinary Git cancellation retains completed command and Git evidence, with unknown values `null`.

Because the proof commands run in the tool's own code, you do not re-run them through a subagent. At the checkpoint, show the user `gate.commands` with the exit codes and output tails. Check that `gate.changedPaths` match the `writes` of the wave. If `rootAgentSwitch` reports a failure, show it to the user.

After every call, first check the result. If it is `aborted` with `reason: 'shell-cleanup-unconfirmed'`, stop work and report `shell-cleanup-unconfirmed` as the primary reason. Do not run more tools or commit before handling this result. Report simultaneous cancellation and known HEAD movement separately as context.

If the result is `aborted` with `reason: 'child-cleanup-unconfirmed'`, stop this delivery before the ordinary HEAD check.

Inspect every task for a possible child writer regardless of task or wave result, including non-hard children.

Inspect every task with `reason: 'phase-drain-unconfirmed'` and its `interruptedPhase` regardless of the wave result or abort reason. This covers all results, including `cancelled`, and non-hard implementers. The `implement` and `correct` phases with operation `prompt` or `wait` can still have a writing child. Treat unknown details as a child that may still be writing until reliable evidence rules it out. Not every incomplete observation means a child is writing: admission or creation can precede a prompt, and report reading or `review-evidence` can follow confirmed idle. Examine any other phase where writing cannot be ruled out. If a child may still write, stop this delivery before the ordinary HEAD check until reliable evidence rules out a writer.

Inspect every task with a terminal `child-timeout`, `cancelled` or `session-error:` result regardless of wave status, including `completed` with blocked tasks. `session-error:` is a reason prefix. A non-hard child can still write after a terminal result, even without `interruptedPhase`. An interrupt acknowledgement is not idle proof. Treat a transport failure that cannot rule out a writer as a possible writer. This includes a transport failure of the tool call itself. If a child may still write, stop this delivery before the ordinary HEAD check until reliable evidence rules out a writer.

If an invocation returns no usable task results, including after an ordinary tool error, treat any unruled-out writer as possible. Stop before the ordinary HEAD check or retry until reliable cleanup evidence rules out every possible writer.

If a tool transport failure can leave the original invocation running, stop before the ordinary HEAD check. Before resuming, obtain reliable evidence that the original invocation cannot start more work. Establish cleanup for all work it started, including every possible child writer and shell. Until both proofs are established, do not launch another wave, an alternate Gate, tests or commit in the same tree. If either proof is unknown, do not resume automatically.

If shell cleanup is uncertain or a child may still write, do not launch another wave, an alternate Gate, tests or commit in the same tree while unsafe. Resume only after a post-acceptance `session.wait` confirms idle, reliable evidence shows no prompt was sent, or unequivocal exact session absence is established for each possible child writer. For an uncertain shell, establish that it and any descendants that could write have stopped. Exceptional shell cleanup requires natural pipe closure and process-group disappearance with `ESRCH`, and does not establish the fate of escaped descendants. A timeout or `DONE` is not proof. If evidence is unknown, do not resume automatically.

If Gate ran during possible child writes, rerun the full wave Gate after cleanup before checkpoint, commit or retry. A missing Gate result is not evidence that Gate did not run. If it cannot be ruled out that Gate ran during possible child writes, apply the same requirement. Rerun all selected proofs, HEAD and changed-path attribution. Re-review any task whose reviewed files may have changed since review unless reliable evidence rules out a change. If re-review is required, keep this delivery stopped. The tool owns reviews for its wave, so do not dispatch reviewers yourself. Do not run a fresh Gate, checkpoint, commit or retry without an authorised recovery path that provides fresh review before a fresh Gate. If no authorised path can rerun this wave's Gate, keep this delivery stopped.

The plugin has no cross-session or manual tree lock. Warn the user not to launch another wave manually in that tree while it is unsafe. Report the partial commands, reports, task `interruptedPhase` details, original errors and triggers where available, along with any simultaneous cancellation and known HEAD movement.

If the result does not have reason `shell-cleanup-unconfirmed` and no child can still write, compare `git rev-parse HEAD` with `baseSha`. If they differ, a subagent committed, so stop and tell the user.

Act on the result as follows:

- `invalid-args`: read the reason, fix the arguments and call the tool again.
- `completed` with `verified` tasks: go to the User Checkpoint, then commit them, even in a mixed wave. At the checkpoint, show the user the `concerns` and `environmentFailures` in the `report` of each `verified` task. Add the tasks to `completed` before the next call.
- `completed` with no `verified` task, `gate` is `null`: run no checkpoint. Act on the `blocked` and `stopped` tasks.
- After any `completed` result, once the safety check above rules out a writer, call the tool again for the tasks in `remaining`, and report the `held` tasks to the user.
- `blocked` task: If the task may still have a writing child, do not retry it until positive evidence rules out a writer. Otherwise, edit the arguments of the task and call the tool again. Answer a `NEEDS_CONTEXT` in its `brief`. Raise its `tier` for a reasoning-capacity `BLOCKED`. Treat `BLOCKED_BY_SIBLING` as an ordinary `BLOCKED`, and call again once the sibling is verified and in `completed`.
- `stopped` task: show the user the reviews, or the failing `checks` when the reason is `checks-failed`. The user decides whether to add it to `stopped` or adjust it.
- `gate-failed`: the partial edits of a `stopped` or `blocked` task in the same wave stay in the tree while the gate runs. Before you go to the user, check whether the failure comes from them. Show the user the gate output and say which task the failing output points at.
- `aborted`: stop the work and show the user the reason.
- `nothing-to-run`: report the `held` tasks to the user.

If the `implement_wave` tool is not available, run the Per-Wave Pipeline below with the native `subagent` tool in the foreground. Run one task per wave, in plan order.

## Per-Wave Pipeline

Execute waves in order. Each wave follows the same pipeline.

```dot
digraph per_wave_pipeline {
    rankdir=TB;

    "Record the wave base" [shape=box, style=bold];
    "Dispatch every implementer of the wave\n(./implementer-prompt.md, foreground)" [shape=box];
    "Implementer returns" [shape=box];
    "Dispatch that task's hard reviewer\n(code-reviewer / openai/hard, ./reviewer-prompt.md)" [shape=box];
    "Reviewer passes?" [shape=diamond];
    "Continue the implementer with the findings" [shape=box];
    "Stamp the task: hash of each path in writes" [shape=box];
    "Every task passed or a stopped task?" [shape=diamond];
    "Wave gate (orchestrator)" [shape=box, style=bold];
    "Gate passes?" [shape=diamond];
    "Fix through the owning implementers" [shape=box];
    "User checkpoint, then commits" [shape=box, style=bold];
    "Mark the wave complete in todowrite" [style=bold];

    "Record the wave base" -> "Dispatch every implementer of the wave\n(./implementer-prompt.md, foreground)";
    "Dispatch every implementer of the wave\n(./implementer-prompt.md, foreground)" -> "Implementer returns";
    "Implementer returns" -> "Dispatch that task's hard reviewer\n(code-reviewer / openai/hard, ./reviewer-prompt.md)";
    "Dispatch that task's hard reviewer\n(code-reviewer / openai/hard, ./reviewer-prompt.md)" -> "Reviewer passes?";
    "Reviewer passes?" -> "Continue the implementer with the findings" [label="no"];
    "Continue the implementer with the findings" -> "Dispatch that task's hard reviewer\n(code-reviewer / openai/hard, ./reviewer-prompt.md)" [label="re-review"];
    "Reviewer passes?" -> "Stamp the task: hash of each path in writes" [label="yes"];
    "Stamp the task: hash of each path in writes" -> "Every task passed or a stopped task?";
    "Every task passed or a stopped task?" -> "Implementer returns" [label="no, wait (a parked BLOCKED_BY_SIBLING task is not awaited)"];
    "Every task passed or a stopped task?" -> "Wave gate (orchestrator)" [label="yes"];
    "Wave gate (orchestrator)" -> "Gate passes?";
    "Gate passes?" -> "Fix through the owning implementers" [label="no"];
    "Fix through the owning implementers" -> "Implementer returns" [label="re-review rule, then re-run all"];
    "Wave gate (orchestrator)" -> "Implementer returns" [label="parked BLOCKED_BY_SIBLING re-run"];
    "Gate passes?" -> "User checkpoint, then commits" [label="yes"];
    "Gate passes?" -> "User checkpoint, then commits" [label="only a stopped task owns the failures (commit question asked)"];
    "User checkpoint, then commits" -> "Mark the wave complete in todowrite";
}
```

1. **Record the wave base** before dispatch. Record `git rev-parse HEAD` and the `git status --porcelain -uall` list. Record the `git hash-object` of each already-dirty path. Copy each already-dirty file into the scratch directory. The copies let reviewers diff files that an earlier wave left dirty.
2. **Dispatch** every implementer of the wave in one message as foreground calls and omit `background`. Background children die when `opencode run` exits. Wait for the results. A wave of one follows the same rule.
3. **Review as each returns.** When an implementer returns `DONE` or `DONE_WITH_CONCERNS`, dispatch that task's `code-reviewer` on `openai/hard` in the foreground, with `background` omitted. Give the reviewer the inputs listed in `./reviewer-prompt.md`. On `[FAIL]`, continue the same implementer through `sessionID`, then review the task again. On `[PASS]`, record the `git hash-object` of every path in the task's `writes` as its approval stamp.
4. **Re-review rule.** Before the checkpoint, review a task again only if the hash of any path in its `writes` differs from its approval stamp. A gate fix, an "Adjust first" round or a sibling-unblock re-run can cause the change. The re-review receives the full task diff. A task in `BLOCKED_BY_SIBLING` is not reviewed until it reaches `DONE`.
5. **Run the wave gate** once every task that is not parked has a reviewer `[PASS]` or is a stopped task. Park a task in `BLOCKED_BY_SIBLING` and leave it for gate step 1. If a task cannot pass review, surface it to the user. It becomes a stopped task when the user chooses to leave it uncommitted. Otherwise, continue the task through its implementer.
6. **Checkpoint** once per wave, then commits.
7. **Start the next wave** only after the checkpoint is resolved and you have recorded a new base.

## Wave Gate

After every task that is not parked or stopped has passed review and **before** the user checkpoint, the orchestrator **MUST** run the wave gate. This is the "trust but verify" step that `../../rules/common/verification.md` requires when accepting any subagent's success report. The reviewers read the code. The orchestrator confirms the artefacts. The gate applies the gate function from the `verification-before-completion` skill to the wave. A parked `BLOCKED_BY_SIBLING` task enters the gate unreviewed, and step 1 resolves it.

1. **Resolve `BLOCKED_BY_SIBLING`** once every task that is not parked has a reviewer `[PASS]` or is a stopped task. This step also runs when every remaining task is parked. Continue each parked child once through `sessionID` with "siblings complete, re-run". The re-run child goes through the review step before the gate continues at step 2. If the child reports it again, the second `BLOCKED_BY_SIBLING` becomes an ordinary `BLOCKED`.
2. **Build the touched list.** Combine three sets of paths. The first is `git diff --name-only <wave-base>`, which includes deletions. The second is the untracked files from `git status --porcelain -uall`. The third is the already-dirty files whose `git hash-object` differs from the wave base. A path already dirty or untracked at the wave base counts as touched only if its `git hash-object` differs from the recorded one. This holds for all three sets. The TDD skill's recipe hides deletions, so the gate states its own command.
3. **Attribute each touched path** to the one task whose `writes` contain it. If a path is in no task's `writes`, stop the gate. Show the path and its diff. Ask the user to assign it to a task or discard it. Never revert on your own. If no task touched a declared test path, send it to the reviewer of the task that declared the path, as a probable missing test.
4. **Confirm the TDD evidence.** Each implementer report **MUST** contain RED to GREEN evidence per `./implementer-prompt.md`. If it does not, continue that implementer through `sessionID` with a request for the missing evidence. You **MUST NOT** wave it through.
5. **Run the whole-project checks** yourself, in this message, for each pillar that the wave touched. The manual fallback runs proofs serially, one after another. Select the same required proofs and respect the same worker settings described in "Running a Wave with implement_wave". Run the checks once. Run additional path-specific verification at project-required times and include other verification commands named by the task specs. Do not rely on the implementers' claimed results. Capture exit codes and pass/fail counts.
6. **Fix a failure in a file that one task wrote.** Use that task's implementer, even if the problem predates the wave. Skip a stopped task, as step 9 states. Continue the owners through `sessionID` with the exact output, in parallel if several own parts. Apply the re-review rule, then re-run the whole gate, because evidence must be fresh after the last change. Do not patch the issue in the orchestrator context, because that pollutes context and defeats `../../rules/common/subagents.md`.
7. **Surface a failure that no single task owns** to the user with the failing output and the candidate tasks. Examples are a file that the wave did not touch, or a mismatch between two tasks over a foundation interface that no task changed. Send a failure traced to a stopped task's files to step 9 instead. Do not guess an owner. The user can direct a fix as a new single-task wave.
8. **Limit the fix loop.** If the same task fails the gate twice on the same check, surface it to the user. If a gate command times out, re-run that command once on its own. If it times out again, report an environment failure to the user. A timeout never re-dispatches an implementer.
9. **Report a stopped task's failures.** A failure owned by a stopped task is reported at the checkpoint, not fixed. It does not block the commits of the passing tasks. This includes a failure in a passing task's check that traces to a stopped task's files.

The gate output (commands run, exit codes, pass/fail counts) is shown to the user at the checkpoint. "The reviewer said it was fine" is not a substitute for the gate.

## User Checkpoint

After the wave gate passes, present one checkpoint for the wave. Present it also when the gate reports only failures owned by a stopped task. For each task show the summary, the reviewer verdict, the implementer's TDD RED to GREEN evidence and the task's own diff. Then show the wave gate commands with their exit codes and pass/fail counts. If the user stopped a task, the whole-project checks stay red until the stopped task is resolved. The gate evidence is non-optional, because without it you have not satisfied `../../rules/common/verification.md`.

If the session's commit preference is "Ask me each time", use one `question` for the wave with the options "Commit all tasks", "Adjust first" and "Skip commit". Commit only when the user chooses "Commit all tasks". A stopped task stays uncommitted.

If the session's commit preference is auto-commit, commit right after you present the summary, unless a stopped task leaves the checks red. In that case you **MUST** ask the commit question even under auto-commit.

**Adjust first.** Map the user's request to tasks by path. Continue the owners through `sessionID`, in parallel when their `writes` are disjoint. Apply the re-review rule, re-run the gate, and ask the same question again. If the request needs a path outside every `writes`, ask the user which task gets it, or run it as a new single-task wave. A new single-task wave runs the full pipeline, including its own checkpoint.

**Commits.** Make one commit per task, in plan order. Stage the task's touched paths with `git add -A -- <paths>`, which includes deletions. Commit with `git commit -m "<subject>" -- <paths>`, so that anything the user had staged stays out of the commit. Use the existing message conventions. Never use `-a` and never use `--no-verify`. If a commit hook fails, stop and report which tasks were committed and which were not. After the last commit, `git status --porcelain -uall` must show no path that the wave touched.

**Skip commit.** Path staging cannot split hunks, so a later task that writes a path left uncommitted would commit both changes together. The checkpoint warns when a later wave's `writes` overlap such paths. It also flags a file that was dirty before the wave and that a task changed.

If the user leaves one task uncommitted and the rest pass, the passing tasks commit. The stopped task stays uncommitted and the checkpoint lists it.

## Handling Implementer Status

Implementer subagents report one of five statuses:

- **DONE**: proceed to review
- **DONE_WITH_CONCERNS**: read the concerns. If they are about correctness or scope, address them before review. If they are observations ("this file is getting large"), note them and proceed to review. If the implementer reports a duplicate that it must extract outside its `writes`, schedule an extraction task in a later wave. If no later wave exists, run it in a new final wave after the integration wave.
- **NEEDS_CONTEXT**: answer as each notice arrives and continue the child through `sessionID` in the foreground. Answer each notice as it arrives. If the answer needs the user, ask one question while siblings run. If the answer adds a path to `writes`, check that the path is disjoint from every sibling's `writes`. If it is not disjoint, surface the plan change to the user.
- **BLOCKED_BY_SIBLING**: the report names the command, quotes the error line that names a file, and states that the file is outside the task's `writes`. Do not review the task yet. Resolve it at the wave gate. If the file is in no sibling's `writes`, or the wave has one task, treat the status as an ordinary `BLOCKED`.
- **BLOCKED**: assess the blocker. If it is context, provide the missing context. If the approved task is genuinely difficult, narrow it or route it to `complex-worker` on `openai/hard`. Do not retry on a cheaper role first. If the task is too large, break it into smaller pieces. If the plan itself is wrong, stop and surface to the human per `../../rules/common/workflow.md`.

If an implementer reports that its task is harder than expected, dispatch the task again to `complex-worker` as a new child in the same wave. The brief says that the earlier partial edits in its `writes` are still in the tree. `sessionID` continues a child only in the same role, so do not use it for this.

Every report carries an "Environment failures" field. A timeout is never RED or GREEN evidence. The implementer retries once, and the orchestrator re-runs the command serially at the gate.

The rules in `../_shared/subagent-dispatch.md` forbid ignoring an escalation or forcing the same model to retry without changing anything.

## Feature Test Prune

After the last wave's checkpoint, run the PRUNE stage of `../test-driven-development/SKILL.md` once for the whole feature. Implementers do not prune. The prune covers every touched file of the feature since the prune base that you recorded at session start.

- If there is no touched test file, skip the prune and say so in the completion report. In the no-git flow, this applies when `diff -rqN` reports no test file.
- If the audit has no REMOVE and no MERGE, nothing changes and nothing is asked.
- If the user approves one or more REMOVE or MERGE, apply them as the PRUNE procedure says. Then re-run the project's full test command and linter, and cite the output.
- If that re-run passes, commit the removals and merges as one extra commit under the session's commit preference. Under auto-commit, commit without asking. Under "Ask me each time", ask one commit question. Follow the path-limited commit rules of `## User Checkpoint`.
- If that re-run fails, restore the removed tests from the restore record, drop the assertions that each MERGE added, and report the failure. Then continue to the final review without the removals.
- If the audit reports an uncovered behaviour, write its test in a new single-task wave through an implementer. The wave uses the full per-wave pipeline: review, gate, checkpoint, and commit under the session's commit preference. The orchestrator does not write the test itself. Then audit again with `[SCOPE]` limited to the tests that wave added. Handle the results of that audit under the bullets above, and treat the prune as resolved when it ends.

## Final Feature-Level Review

After every wave has run, every task must be committed or set aside per the user's preference. Then you **MUST** run a final feature-level review against the cumulative work range. Do this before you report the feature complete. The task reviewers see one task at a time. The final review sees the feature as a whole. It catches issues that only emerge across task boundaries (inconsistent naming, drifting interfaces, integration gaps, leaked test scaffolding).

The procedure:

1. **Identify the feature range.** Capture it only after the feature test prune is resolved, so that the review sees the pruned diff. Capture the base commit (`HEAD` at session start) and the head commit (current `HEAD`). Include the uncommitted diff of any skipped waves. Also include any prune removals left uncommitted because the user declined the extra prune commit.
2. **Check the wave bookkeeping.** Every extraction task scheduled from a duplicate report ran and was committed. No `DONE_WITH_CONCERNS` item is left unresolved. The `git show --name-only` of each task commit is a subset of that task's `writes`. Every task's declared tests exist.
3. **Invoke `requesting-code-review`** against that range. For this final review, it dispatches `final-reviewer` on `openai/review` using `skills/requesting-code-review/code-reviewer.md`, with the complete diff and verification evidence. This is the production-readiness review mandated by `../../rules/common/code-review.md`. The task reviews do not replace it.
4. **Process the reviewer output via `receiving-code-review`.** Apply severity discipline per `../../rules/common/code-review.md`:
   - **Critical** issues: stop and fix before reporting completion. Continue the implementer for the affected task scope in a new single-task wave. Run the full pipeline including the wave gate, then re-run the feature-level review.
   - **Important** issues: same as Critical for orchestrated work. Fix before completion.
   - **Minor** issues: log them in the completion report. The user decides whether to address them in this session or later.
5. **Run `verification-before-completion`** against the feature range. The wave gates verified each wave in isolation. This final pass verifies the feature as a whole. Run the project's full test suite, the linter, the build, and any feature-specific verification the design called out. Cite the output.
6. **Report completion** with: the list of tasks completed, the feature-level review verdict, the verification commands and their outputs, and any deferred Minor issues.

You **MUST NOT** report the feature complete without steps 3 and 5 having been run in this message. The wave gates do not satisfy `../../rules/common/verification.md` for the feature claim. Only a fresh feature-level run does.

The wording of this skill cannot prove the behaviour of a parallel run. The first real parallel run is the true check, and you report its result to the user.

## Worked Example

```
You: I'm using Subagent-Driven Development to implement this design.

[git-dir equals git-common-dir: main worktree, ask user: commit preference]
User chose: Ask me each time
[Record the prune base]

[Run complexity-triage]
Classification: COMPLEX

[Decompose: 3 tasks, 2 waves]
Wave 1: Task 1 (install-hook command) and Task 2 (verify/repair modes)
  writes are disjoint, neither consumes the other, both stack-specialist / openai/easy
Wave 2: Task 3 (register both commands in the CLI entry point), integration wave of one

[Wave 1: git rev-parse HEAD and git status as baseSha and dirtyAtBase, then one implement_wave call with both tasks]
Tool result: completed, both tasks verified, task 2 after one correction round, gate.passed true
[Compare git rev-parse HEAD with baseSha: equal]
gate.commands: just cli check exit 0, just cli test exit 0 (78 passed)

[Checkpoint: both summaries, verdicts, TDD evidence, diffs, gate.commands with exit codes and output tails]
[Ask: Commit all tasks / Adjust first / Skip commit]
User: Commit all tasks
[Commit Task 1, then Task 2, each limited to its own paths]

[Wave 2: one implement_wave call for task 3, checkpoint, commit]

[Feature test prune: the audit has no REMOVE and no MERGE, so nothing is asked]

[Final feature-level review: requesting-code-review, then verification-before-completion]

Done.
```

## Prompt Templates

- `./implementer-prompt.md`: the implementer prompt used by this workflow and `fast-path-implementation`
- `./reviewer-prompt.md`: dispatch the combined reviewer subagent for each task review

## Integration

- **brainstorming** (and its mode skills `brainstorming-standard`, `brainstorming-committee`, `brainstorming-skip`): produces the design this skill implements
- **work-on-ticket**: recovers context from tickets in new sessions and hands it to the `brainstorming` router, which produces the design this skill implements
- **complexity-triage**: invoked at the start to classify the work
- **fast-path-implementation**: receives SIMPLE work handed off from this skill
- **test-driven-development**: the cycle every implementer subagent follows for each task
- **requesting-code-review**: for the code review prompt used by reviewer subagents
