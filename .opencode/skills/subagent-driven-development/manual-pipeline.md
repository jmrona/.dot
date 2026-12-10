# Manual Wave Pipeline

Read this file only when the `implement_wave` tool is not available. It replaces the tool for each wave of `./SKILL.md`, which still owns the plan, the checkpoint, the commits, the feature test prune and the final review.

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
5. **Run the whole-project checks** yourself, in this message, for each pillar that the wave touched. The manual fallback runs proofs serially, one after another. Select the same required proofs and respect the same worker settings described in "Running a Wave with implement_wave" of `./SKILL.md`. Run the checks once. Run additional path-specific verification at project-required times and include other verification commands named by the task specs. Do not rely on the implementers' claimed results. Capture exit codes and pass/fail counts.
6. **Fix a failure in a file that one task wrote.** Use that task's implementer, even if the problem predates the wave. Skip a stopped task, as step 9 states. Continue the owners through `sessionID` with the exact output, in parallel if several own parts. Apply the re-review rule, then re-run the whole gate, because evidence must be fresh after the last change. Do not patch the issue in the orchestrator context, because that pollutes context and defeats `../../rules/common/subagents.md`.
7. **Surface a failure that no single task owns** to the user with the failing output and the candidate tasks. Examples are a file that the wave did not touch, or a mismatch between two tasks over a foundation interface that no task changed. Send a failure traced to a stopped task's files to step 9 instead. Do not guess an owner. The user can direct a fix as a new single-task wave.
8. **Limit the fix loop.** If the same task fails the gate twice on the same check, surface it to the user. If a gate command times out, re-run that command once on its own. If it times out again, report an environment failure to the user. A timeout never re-dispatches an implementer.
9. **Report a stopped task's failures.** A failure owned by a stopped task is reported at the checkpoint, not fixed. It does not block the commits of the passing tasks. This includes a failure in a passing task's check that traces to a stopped task's files.

The gate output (commands run, exit codes, pass/fail counts) is shown to the user at the checkpoint. "The reviewer said it was fine" is not a substitute for the gate.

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
