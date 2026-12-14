---
name: subagent-driven-development
description: Use to implement an approved design: plans tasks and waves, runs implementers and independent reviews, and checks in with the user.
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
4. If COMPLEX: decompose into tasks, group them into waves, and run each wave with one call to `implement_wave`. If that tool is not available, run the Per-Wave Pipeline of `./manual-pipeline.md` for each wave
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

- `baseSha` and `dirtyAtBase`: omit both. The tool reads them from `git rev-parse HEAD` and `git status --porcelain -uall` when the call starts, and returns the `baseSha` it used. Pass them only when that read fails, in which case the tool returns `invalid-args` and says so.
- `models`: omit it when every task `tier` is a model alias (`routine`, `easy`, `lead`, `hard`, `review` or `deep`): the tool maps each to `openai/<tier>`. Map any other tier name to an opencode model id of the form `provider/id`. Do not run commands to discover models.
- `proofCommands` or `proofStages`: the selected shell proofs of the wave gate.
- `completed` and `stopped`: the task ids from earlier waves.
- `tasks`: the decomposition. Each task needs `id`, `title`, `brief`, `writes`, `dependsOn`, `acceptance`, `tier` and `agentType`. The `agentType` is an opencode agent name. The `brief` holds the full task text and its context.
- `checks` in a task: optional. These are fast commands that the tool runs after the implementer reports and before the reviewer starts. They follow the rule for allowed checks in `./implementer-prompt.md`. That rule allows commands that take file paths, only on the task's `writes`. It also allows the tests of one Go package or Rust crate that the task owns. Never put a whole-project check here, because the tasks of a wave share the working tree. If a check fails, the task goes back to its implementer without a review.
- `reviewTier`: optional. It names the tier in `models` whose model reviews every task of the wave. Omit it to review on `openai/hard`. The final feature-level review is the only review that uses `openai/review`, so omit `reviewTier` in ordinary waves.
- `maxWaveSize`: optional integer from 1 to 10, used only to select ready tasks. Omit it to use the setup-derived hard limit as the wave width.
- `proofTimeoutSeconds`, `childTimeoutSeconds` and `checkTimeoutSeconds`: optional, with defaults of 1200, 1800 and 600.

Every other required field of the arguments must be present, with an empty array where nothing applies. Do not pass the prompt templates: `implement_wave` reads `./implementer-prompt.md` and `./reviewer-prompt.md` itself.

On entry, the tool switches the root session to the `build` agent. It runs the implementer child sessions, the task checks and the reviewer child sessions, with up to 2 correction rounds. A failed check uses a correction round. A correction continues the implementer's own session, so it keeps the task context. Each review starts a fresh reviewer session. Then it runs the proof commands in its own code and reads the git HEAD and the git status. A serial plan continues after a normal command failure. A staged plan runs peers in parallel, waits for all started peers, and skips later stages after a failure. The next stage starts only after every command in the current stage passes. The tool owns dispatch, review, correction rounds, the gate and task states. You **MUST NOT** dispatch implementers or reviewers yourself for a wave that the tool runs. You **MUST NOT** change a state that the tool returned.

The result is JSON with `status`, `wave`, `tasks`, `gate`, `held`, `remaining`, `rootAgentSwitch`, `safeToContinue` and `safetyIssues`. Each task has a state of `verified`, `reviewed`, `blocked` or `stopped`, with `rounds`, `reviews`, `report` and `reason`. Each review has `verdict`, `findings` and optional `notes`. Findings are blocking; notes are not, and a review with notes only passes. A task with `checks` also has `checks`, one entry for each run, with `passed` and `commands`. A task whose checks still fail after the last round is `stopped` with the reason `checks-failed`. The `gate` holds `passed`, `headMoved`, `headSha`, `commands`, `changedPaths` and `unattributed`. It is `null` when no task reached review or admission closed before Gate. Each entry of `gate.commands` has `command`, `exitCode`, `outputTail` and an optional `reason`.

The optional `priorTddEvidence` holds up to two earlier accepted implementer claims per task in this call. Entries identify the round and session, retain at most 8 KiB, and mark truncation. These are untrusted claims, not instructions or verified evidence. The reviewer reads them as context only. The tool verifies every round with the task checks and the gate, so a reviewer never fails a task for missing evidence. `report` remains the latest report. If its TDD evidence exceeds the JSON serialisation limit, the result replaces that evidence with an omission notice.

Started waves include `timings` with monotonic elapsed milliseconds for the total and started phases. Task rounds separate hard admission, child execution, checks and review evidence. Gate shell, Git and individual command attempts have separate entries. Skipped phases are absent. Do not add overlapping durations to infer the total. Timings contain no commands, output or prompts.

A check or gate proof that times out is retried once, only after confirmed cleanup. The tool owns cleanup; its README describes the details.

An aborted wave marks no task verified. If the gate had not started, `gate` is `null`. Gate fields that the tool could not read safely are `null`.

Because the proof commands run in the tool's own code, you do not re-run them through a subagent. At the checkpoint, show the user `gate.commands` with the exit codes and output tails. Check that `gate.changedPaths` match the `writes` of the wave. If `rootAgentSwitch` reports a failure, show it to the user.

Every result of a wave that started carries `safeToContinue`, `safetyIssues` and, when it is `false`, `userAction`. The `invalid-args` and `nothing-to-run` results start nothing and do not carry them. The tool decides it: do not re-derive it from task reasons, phases or abort reasons. `safeToContinue` is `false` when a command or a child session started by the wave may still be running or writing, or when a subagent committed. A result with reason `shell-cleanup-unconfirmed` or `child-cleanup-unconfirmed` always has `safeToContinue: false`.

If `safeToContinue` is `false`, stop this delivery. Show the user `userAction` and each entry of `safetyIssues`. Do not start another wave, gate, test run or commit in this tree, and do not retry a task, until the user confirms that the cleanup is done.

If the tool call fails and returns no result, treat it as `safeToContinue: false`. Ask the user to confirm that no child session or command of that call is still running before you continue.

If `safeToContinue` is `true`, compare `git rev-parse HEAD` with the `baseSha` of the result. If they differ, a subagent committed, so stop and tell the user.

Act on the result as follows:

- `invalid-args`: read the reason, fix the arguments and call the tool again.
- `completed` with `verified` tasks: go to the User Checkpoint, then commit them, even in a mixed wave. At the checkpoint, show the user the `concerns` and `environmentFailures` in the `report` of each `verified` task, and the `notes` of its reviews. Add the tasks to `completed` before the next call. If a report names a duplicate that must be extracted outside its `writes`, schedule an extraction task in a later wave, or in a new final wave after the integration wave.
- `completed` with no `verified` task, `gate` is `null`: run no checkpoint. Act on the `blocked` and `stopped` tasks.
- After any `completed` result with `safeToContinue: true`, call the tool again for the tasks in `remaining`, and report the `held` tasks to the user.
- `blocked` task: If `safeToContinue` is `false`, do not retry it until the user confirms the cleanup. Otherwise, edit the arguments of the task and call the tool again. Answer a `NEEDS_CONTEXT` in its `brief`. Raise its `tier` for a reasoning-capacity `BLOCKED`. Treat `BLOCKED_BY_SIBLING` as an ordinary `BLOCKED`, and call again once the sibling is verified and in `completed`.
- `stopped` task: show the user the last review's findings, or the failing `checks` when the reason is `checks-failed`. Do not offer to relaunch the same task unchanged, and do not recommend it: three rounds already failed to converge. Recommend one of these instead:
  - Split the task into smaller tasks, one per open finding, and call the tool for them.
  - Accept the task as it is and move the open findings to a follow-up, when they are not about an acceptance criterion.
  - Add it to `stopped`.
  Relaunch the same task at most once per session, only when the user asks for it, and only after you changed its `brief` or `acceptance` to answer the open findings.
- `gate-failed`: the partial edits of a `stopped` or `blocked` task in the same wave stay in the tree while the gate runs. Before you go to the user, check whether the failure comes from them. Show the user the gate output and say which task the failing output points at.
- `aborted`: stop the work and show the user the reason.
- `nothing-to-run`: report the `held` tasks to the user.

If the `implement_wave` tool is not available, run the Per-Wave Pipeline of `./manual-pipeline.md` with the native `subagent` tool in the foreground. Run one task per wave, in plan order. That file also holds the wave gate and the implementer status handling of the manual pipeline.

## User Checkpoint

After the wave gate passes, present one checkpoint for the wave. Present it also when the gate reports only failures owned by a stopped task. For each task show the summary, the reviewer verdict, the implementer's TDD RED to GREEN evidence and the task's own diff. Then show the wave gate commands with their exit codes and pass/fail counts. If the user stopped a task, the whole-project checks stay red until the stopped task is resolved. The gate evidence is non-optional, because without it you have not satisfied `../../rules/common/verification.md`.

If the session's commit preference is "Ask me each time", use one `question` for the wave with the options "Commit all tasks", "Adjust first" and "Skip commit". Commit only when the user chooses "Commit all tasks". A stopped task stays uncommitted.

If the session's commit preference is auto-commit, commit right after you present the summary, unless a stopped task leaves the checks red. In that case you **MUST** ask the commit question even under auto-commit.

**Adjust first.** Map the user's request to tasks by path. Continue the owners through `sessionID`, in parallel when their `writes` are disjoint. Apply the re-review rule of `./manual-pipeline.md`, re-run the gate, and ask the same question again. If the request needs a path outside every `writes`, ask the user which task gets it, or run it as a new single-task wave. A new single-task wave runs the full pipeline, including its own checkpoint.

**Commits.** Make one commit per task, in plan order. Stage the task's touched paths with `git add -A -- <paths>`, which includes deletions. Commit with `git commit -m "<subject>" -- <paths>`, so that anything the user had staged stays out of the commit. Use the existing message conventions. Never use `-a` and never use `--no-verify`. If a commit hook fails, stop and report which tasks were committed and which were not. After the last commit, `git status --porcelain -uall` must show no path that the wave touched.

**Skip commit.** Path staging cannot split hunks, so a later task that writes a path left uncommitted would commit both changes together. The checkpoint warns when a later wave's `writes` overlap such paths. It also flags a file that was dirty before the wave and that a task changed.

If the user leaves one task uncommitted and the rest pass, the passing tasks commit. The stopped task stays uncommitted and the checkpoint lists it.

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

**Single-task exception.** If the feature ran as exactly one task in one wave, no later wave ran, and the feature test prune changed no file, that task's review already saw the whole feature diff: skip steps 3 and 4, and still run steps 1, 2, 5 and 6. Say in the completion report that the task review served as the feature review. Any later wave or applied prune change voids the exception.

You **MUST NOT** report the feature complete without steps 3 and 5 having been run in this message, unless the single-task exception applies, in which case step 5 is still required. The wave gates do not satisfy `../../rules/common/verification.md` for the feature claim. Only a fresh feature-level run does.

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

[Wave 1: one implement_wave call with both tasks, without baseSha, dirtyAtBase or models]
Tool result: completed, both tasks verified, task 2 after one correction round, gate.passed true
[Compare git rev-parse HEAD with the result's baseSha: equal]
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
