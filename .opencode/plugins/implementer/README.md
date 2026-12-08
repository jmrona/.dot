# implementer

Adds the `implement_wave` tool to opencode. The tool runs one wave of an approved implementation plan. It starts a child session for each task. If the task has checks, the tool runs them. A second child session then reviews the work. If a check or the review fails, the tool repeats the work. Then the tool runs the proof commands of the plan.

## Where it acts

The tool belongs to the root session that calls it. The skill `.opencode/skills/subagent-driven-development/SKILL.md` calls it, once for each wave. On entry, the tool switches the root session to the `build` agent.

The child sessions are children of the root session. Each implementer uses the `agentType` that the task names. The tool starts a reviewer only after the implementer reports success, the task checks pass, and the tool collects evidence. Each correction round follows the same sequence, up to 3 attempts.

## What it hooks

The plugin has the id `implementer`. In `setup`, it registers one tool, `implement_wave`, through `tool.transform`. It registers no other hook and no command.

The tool blocks until the wave ends. It returns the wave result as JSON text. The arguments are these:

- `baseSha`: the commit that HEAD must still be at when the wave ends.
- `dirtyAtBase`: the paths that were already changed before the wave.
- `models`: a map from each tier name to a model id of the form `provider/id`.
- exactly one of `proofCommands` or `proofStages`: the shell proofs of the gate.
- `completed` and `stopped`: the ids of the tasks from earlier waves.
- `tasks`: each task has `id`, `title`, `brief`, `tier`, `agentType`, `writes`, `dependsOn` and `acceptance`. A task can also have `checks`, an array of shell commands.
- `reviewTier`: optional. The tier in `models` whose model reviews every task of the wave. Without it, the reviewer uses `openai/hard`.
- `proofTimeoutSeconds`: optional, 1200 by default.
- `childTimeoutSeconds`: optional, 1800 by default.
- `checkTimeoutSeconds`: optional, 600 by default.

## How it works

1. The tool validates the arguments. If a problem exists, it returns `invalid-args` with the `problem` text. The problem can be any of these:

   - a wrong field type or a non-positive timeout
   - a duplicate task id
   - a dependency that is neither in the plan nor in `completed`
   - a dependency cycle
   - two unordered tasks that write the same path
   - a tier with no model in `models`
   - a `checks` field that is not an array of non-empty strings
   - a `reviewTier` that is empty or has no model in `models`
   - both proof forms, neither proof form, or an invalid proof plan
2. The tool selects the wave. It takes the pending tasks, which are the tasks not in `completed` or `stopped`. It holds back every task that depends, directly or indirectly, on a stopped task. It runs the tasks whose dependencies are all in `completed`, up to the hard limit from `rate-guard/config.json`. Without that file, the limit is 2. The rest are `remaining`. If no task can run, it returns `nothing-to-run` with `held` and `remaining`.
3. The tool switches the root session to `build` and reads the working directory of the root session. The result field `rootAgentSwitch` reports `switched`, `already-build` or `failed: <message>`. If the root session has no working directory, the tool returns `aborted` with a reason.
4. The tasks of the wave run in parallel. For each task, the tool creates an implementer child session with the model of the task tier. The prompt holds a subagent preamble, the implementer template, the task fields, the base SHA, a rule against git writes, and the reply format.
5. If the task has `checks`, the tool runs them one after another with `sh -c` in the working directory. It stops at the first failure. Each check gets `checkTimeoutSeconds` and runs once more if it times out. If a check fails, the tool skips the review and starts a correction round. The round carries the failing command and the last 40 lines of its output. The implementer prompt lists the checks, so the implementer can run them first.
6. The tool then collects change evidence before it requests a reviewer slot. The read-only reviewer receives the task, the implementer report, and the evidence. The reviewer must not run shell commands.
7. If the verdict is `FAIL`, the tool starts a new implementer session with the findings in a correction round. The session reads the earlier edits from the working tree. The checks and a new review follow. The tool allows 2 correction rounds in all, for failed checks and failed reviews together. A task therefore gets at most 3 implementer sessions.
8. After the wave, the tool runs the gate, but only if at least one task passed its review. If no task did, the result is `completed` and `gate` is `null`.

### Child sessions

Each child session ends with a fenced `json` block in its last assistant message. The tool reads the last such block. The implementer block needs `status`, `summary`, `tddEvidence`, `concerns` and `environmentFailures`. The reviewer block needs `verdict` and `findings`.

A child run fails with one of these reasons:

- `invalid-report`: the block is missing or lacks a required field.
- `child-timeout`: the session did not end within `childTimeoutSeconds`. The tool interrupts it.
- `cancelled`: the call was aborted. The tool interrupts the session.
- `session-error: <message>`: the model id is not `provider/id`, or a session call failed.

A model that is exactly `openai/hard` needs a slot from the rate-guard semaphore. The tool holds the slot while the child runs and releases it afterwards. If no slot is granted, the run fails with `session-error: no hard slot`.

### Review evidence

Each review receives separate patches from the wave base to the Git index and from the index to the working tree. The tool includes non-ignored untracked additions, including empty files. It requests Git binary patches and shows symlinks without reading their targets.

Paths in `writes` are relative to the Git worktree root. A path covers itself and its descendants. Use `.` for the whole worktree. An empty list covers nothing.

The prompt lists sibling paths from the selected wave without attaching sibling-only content. If scopes overlap, the evidence can contain both tasks' edits. The prompt flags in-scope paths from `dirtyAtBase` by name. It does not supply their earlier contents.

The collector has a 64 MiB combined evidence limit per review. It uses `childTimeoutSeconds` as a separate deadline that does not reduce the reviewer's wait timeout. Unreadable, incomplete, oversized or timed-out evidence blocks only the affected task. The tool does not request a reviewer slot or start a correction for that failure. Cancellation interrupts collection and aborts the wave.

### Templates

At setup, the plugin reads `implementer-prompt.md` and `reviewer-prompt.md` from `skills/subagent-driven-development/`, next to the `plugins` folder. It uses the last `text` code block of each file and removes four leading spaces from each line. If a file has no closed `text` block, the read fails with a message that names the file.

### Task states

- `reviewed`: a reviewer returned `PASS`. After a passing gate, the state becomes `verified`.
- `blocked`: the implementer did not report success, a child run failed, or the tool could not collect review evidence. The `reason` holds the cause. A reviewer reply with no valid verdict counts as a `FAIL` with the finding `The reviewer returned no valid verdict.`
- `stopped`: the review or the checks still failed after the last correction round. The reason is `review-failed` or `checks-failed`.

Each task also has `rounds`, `reviews` and `report`. A task with `checks` also has `checks`: one entry for each run, with `passed` and `commands`. Each command entry has `command`, `exitCode`, `outputTail` and an optional `reason`.

### Gate

The orchestrator selects the proofs from the project's requirements. The tool does not infer commands or pillars.

Pass exactly one of `proofCommands` or `proofStages`. `proofCommands` is an array of strings that runs in serial and continues after a normal failure. Use `proofCommands: []` when no shell proofs apply. `proofStages` is a non-empty array of non-empty stages containing non-blank command strings. Stage commands cannot contain NUL bytes.

Commands in a stage run in parallel. The gate waits for all started commands before it skips later stages after a failure. The next stage starts only after every command in the current stage passes. The results follow declared order, not completion order. Use a shared stage only for commands the project documents or verifies as independent. Put dependent commands in different stages, with prerequisites in earlier stages. Keep unknown independence serial.

For example, if `check-alpha` and `check-beta` are independent and `verify-integration` depends on both, the plan can contain:

```json
{
  "proofStages": [
    ["check-alpha", "check-beta"],
    ["verify-integration"]
  ]
}
```

The gate runs each proof command with `sh -c` in the working directory. Each command that times out after `proofTimeoutSeconds` runs once more. Ordinary failures are not retried. If a command times out again, its entry has `exitCode` of `null` and the reason `environment-timeout`. Each entry keeps the last 40 lines of output.

Each proof command gets a closed standard input, so a command that waits for input ends instead of hanging until the timeout. The gate counts a command as finished when its output closes, not when the shell exits. A background process that inherits the output, such as a port-forward or a test server started with `&`, keeps the gate waiting. If the output closes 1 second or more after the shell exits, the entry has `waitedAfterExitMs` with that wait.

While the gate runs, it appends each command, its output, its exit and its duration to `progress/gate.log` in the plugin folder. Follow it with `tail -f ~/.config/opencode/plugins/implementer/progress/gate.log`. Commands of one stage write to the log at the same time, so their output lines can interleave. The `START`, `EXIT` and `END` lines name their command.

In staged `proofStages` mode, `gate.commands` contains only attempted commands, including commands that fail or fail to launch, in declared order. Skipped commands have no result. In legacy `proofCommands` mode, a synchronous launch exception can reject the gate without a `gate.commands` response.

The gate then reads `git rev-parse HEAD` and `git status --porcelain -uall`. The gate passes only if all of these hold:

- HEAD still equals `baseSha`.
- Every proof command exited with 0.
- Every changed path is in `dirtyAtBase` or in the `writes` of a task of the wave.

The wave status follows from the gate:

- `completed`: the gate passed, or it did not run.
- `gate-failed`: a proof command failed or a changed path is unattributed. `gate.unattributed` contains only unattributed paths.
- `aborted`: HEAD moved, which means that a subagent committed. The reason says so. A cancelled call also gives `aborted` with the reason `cancelled`, and the gate does not run.

The result holds `status`, `wave`, `tasks`, `gate`, `held`, `remaining` and `rootAgentSwitch`.

## Configuration

The plugin reads `../rate-guard/config.json` at setup, in the folder of the rate-guard plugin. It uses the key `maxConcurrentHardSubagents`, a whole number from 1 to 10. The value sets how many child sessions with the `openai/hard` model can run at the same time. It also sets the largest number of tasks in one wave.

The plugin logs a warning and uses the limit 2 in two cases. Either the file is missing or unreadable, or the key is not a whole number from 1 to 10.

The plugin has no other setting. The model of each tier and the timeouts come from the tool arguments.

## State

The plugin writes the wave progress files and the gate log `progress/gate.log` in its own folder. The gate log grows with every wave; delete it whenever you like. Its only other state is the slot count of the semaphore in memory. The child sessions are ordinary opencode sessions, and the tasks edit the working tree.

## Installation

opencode loads plugins from `~/.config/opencode/plugins/<name>/`. The repository copy is `.opencode/plugins/implementer/`. The dependency `@opencode-ai/plugin` is declared in `.opencode/package.json`.

From the repository root, run these commands:

```bash
node lab/promote.mjs
node lab/promote.mjs --apply
```

The first command prints a preview and writes nothing. The second command copies the harness. See the section "Promote the harness" in the root `README.md`.

The plugin imports code from two other plugins. Promote copies them with the rest of the harness, so do not remove them:

- `rate-guard`: the semaphore, the limit loader and `config.json`.
- `mode-switch`: the code that switches the root session to `build`.

The plugin also reads the two templates of the skill `subagent-driven-development`. Promote skips `config.json` inside plugin folders, so a first install has no `rate-guard/config.json`. Copy it by hand as the `rate-guard` README describes. Without it, the plugin still works with the limit 2.

## Known limits

- The gate stops a timed-out proof command by sending only `SIGTERM` to its process group. It sends no stronger signal.
- The evidence is cumulative. It is not an atomic snapshot or proof of authorship. The 64 MiB limit bounds evidence collection, not model input.
- The tool runs at most as many tasks per call as the hard limit. Call it again for the `remaining` tasks. The limit is read at setup, so a later `/hard-limit` change applies to the wave size after a restart.
- The tasks of a wave share the working tree, so a check can see the half-done edits of another task. Keep checks on the task's own `writes`.
- The checks have no row in the progress panel. Their results are in the task result.
- Only a model that is exactly `openai/hard` takes a slot. Other models are not limited, so a wave with another `reviewTier` is not limited either.
- A task whose third review still fails is `stopped`. The tool does not retry it in the same call.
- The gate does not run if no task reached `reviewed`.
- The gate compares changed paths with `writes` exactly, even when the evidence includes descendants of a declared directory.

## Tests

```bash
node --test .opencode/plugins/implementer/*.test.ts
```

## Turning it off

Remove the folder `~/.config/opencode/plugins/implementer/` or move it out of `~/.config/opencode/plugins/`. The tool `implement_wave` then no longer exists.

Without the tool, the skill runs its Per-Wave Pipeline with the native `subagent` tool in the foreground, one task per wave, in plan order.
