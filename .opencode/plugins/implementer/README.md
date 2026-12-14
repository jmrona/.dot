# implementer

Adds the `implement_wave` tool to opencode. The tool runs one wave of an approved implementation plan. It starts a child session for each task. If the task has checks, the tool runs them. A second child session then reviews the work. If a check or the review fails, the tool repeats the work. Then the tool runs the proof commands of the plan.

## Where it acts

The tool belongs to the root session that calls it. The skill `.opencode/skills/subagent-driven-development/SKILL.md` calls it, once for each wave. On entry, the tool switches the root session to the `build` agent.

The child sessions are children of the root session. Each implementer uses the `agentType` that the task names. The tool starts a reviewer only after the implementer reports success, the task checks pass, and the tool collects evidence. Each correction round follows the same sequence, up to 3 attempts.

## What it hooks

The plugin has the id `implementer`. In `setup`, it registers one tool, `implement_wave`, through `tool.transform`. It registers no other hook and no command.

The tool blocks until the wave ends. It returns the wave result as JSON text. The arguments are these:

- `baseSha`: optional. The commit that HEAD must still be at when the wave ends. Without it, the tool reads `git rev-parse HEAD` in the root session's directory when the call starts. The result returns the `baseSha` that the wave used.
- `dirtyAtBase`: optional. The paths that were already changed before the wave. Without it, the tool reads them from `git status --porcelain -uall`, with the same parsing as the gate. If either read fails, the call returns `invalid-args` and asks for both fields.
- `models`: optional. A map from each tier name to a model id of the form `provider/id`. A tier named after a model alias (`routine`, `easy`, `lead`, `hard`, `review` or `deep`) that has no entry maps to `openai/<tier>`. Any other tier needs an entry.
- exactly one of `proofCommands` or `proofStages`: the shell proofs of the gate.
- `completed` and `stopped`: the ids of the tasks from earlier waves.
- `tasks`: each task has `id`, `title`, `brief`, `tier`, `agentType`, `writes`, `dependsOn` and `acceptance`. A task can also have `checks`, an array of shell commands.
- `reviewTier`: optional. The tier in `models` whose model reviews every task of the wave. Without it, the reviewer uses `openai/hard`.
- `maxWaveSize`: optional integer from 1 to 10. It limits ready-task selection only.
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
   - a `maxWaveSize` that is not an integer from 1 to 10
   - both proof forms, neither proof form, or an invalid proof plan
   - an omitted `baseSha` or `dirtyAtBase` that git cannot supply. The tool reads git only after every other check passes and a task can run.
2. The tool selects the wave. It takes the pending tasks, which are the tasks not in `completed` or `stopped`. It holds back every task that depends, directly or indirectly, on a stopped task. It selects ready tasks in plan order, up to `maxWaveSize` when present. Otherwise it uses the hard limit loaded at setup. Without the configuration file, the limit is 2. The rest are `remaining`. If no task can run, it returns `nothing-to-run` with `held` and `remaining`.
3. The tool switches the root session to `build` and reads the working directory of the root session. The result field `rootAgentSwitch` reports `switched`, `already-build` or `failed: <message>`. If the root session has no working directory, the tool returns `aborted` with a reason.
4. The tasks of the wave run in parallel. For each task, the tool creates an implementer child session with the model of the task tier. The prompt holds a subagent preamble, the implementer template, the task fields, the base SHA, a rule against git writes, and the reply format.
5. If the task has `checks`, the tool runs them one after another with `sh -c` in the working directory. It stops at the first failure. Each attempt gets `checkTimeoutSeconds`. The tool retries a timeout once only after confirmed cleanup and while admission stays open. If a check fails, the tool skips the review and starts a correction round. The round carries the failing command and its output tail. The implementer prompt lists the checks, so the implementer can run them first.
6. The tool then collects change evidence before it requests a reviewer slot. The read-only reviewer receives the task, the implementer report, and the evidence. The reviewer must not run shell commands.
7. If the verdict is `FAIL`, the tool sends the findings to the same implementer session in a correction round. The session keeps its task context and its earlier edits stay in the working tree. A correction prompt carries only the findings, the acceptance criteria, the checks and the reply format. The checks and a new review in a fresh reviewer session follow. The tool allows 2 correction rounds in all, for failed checks and failed reviews together. A task therefore gets at most 3 implementer turns, all in one session.
8. After the wave, the tool runs the gate, but only if at least one task passed its review. If no task did and no abort occurred, the result is `completed` and `gate` is `null`.

### Child sessions

Each child session ends with a fenced `json` block in its last assistant message. The tool reads the last such block. The implementer block needs `status`, `summary`, `tddEvidence`, `concerns` and `environmentFailures`. The reviewer block needs `verdict` and `findings`, and may add `notes`. Findings are blocking issues only; notes are non-blocking and never cause a correction. A note list that is not an array of strings is dropped. The review prompt tells the reviewer which task checks passed in this round and, from the first correction on, lists the earlier findings so that the reviewer checks them before adding new ones. It also tells the reviewer never to fail a task for missing command output or TDD evidence.

The optional `priorTddEvidence` records up to two earlier accepted implementer claims per task in this call. Each entry names its round and session, retains at most 8 KiB, and marks truncation. Reviewers receive these claims as untrusted context, not verified evidence. A correction does not receive them, because its session already holds them. The tool verifies every round with the task checks and the gate. `report` remains the latest report. If its TDD evidence exceeds the JSON serialisation limit, the result replaces that evidence with an omission notice.

A child run fails with one of these reasons:

- `invalid-report`: the block is missing or lacks a required field.
- `child-timeout`: the session did not end within `childTimeoutSeconds`. The tool interrupts it.
- `cancelled`: the call was aborted. The tool interrupts the session.
- `session-error: <message>`: the model id is not `provider/id`, or a session call failed.

A model that is exactly `openai/hard` needs a slot from the implementer's own admission queue. If no prompt was sent, the slot can be released when its handling ends. Once a prompt is sent, the slot stays held until a successful `session.wait` started after prompt acceptance or unequivocal exact session absence. An interrupt reply, timeout or transport failure is not proof. A late custody-only wait can release the slot without changing the returned result. Without proof, it remains held and never increases the existing limit. If no slot is granted, the run fails with `session-error: no hard slot`.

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

An unconfirmed remote phase is blocked with `reason: 'phase-drain-unconfirmed'` and `interruptedPhase`. That field identifies the phase and round, and can include `sessionID` and operation `admission`, `create`, `prompt`, `wait` or `report`. An unconfirmed hard child cleanup instead has `reason: 'child-cleanup-unconfirmed'` and can include the trigger and interrupt error in `interruptedPhase`. Incomplete observation does not always mean a child is writing. For example, creation can precede the prompt, and report reading can follow confirmed idle.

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

The gate runs each proof command with `sh -c` in the working directory. If a proof reaches its deadline of `proofTimeoutSeconds`, the gate runs it once more only after confirmed cleanup and while admission stays open. Ordinary failures, cancellation and uncertain cleanup are not retried. If the retry also times out with confirmed cleanup, its entry has `exitCode` of `null` and the reason `environment-timeout`. If retry cleanup is unconfirmed, the entry reports `shell-cleanup-unconfirmed` and the wave aborts. Each entry keeps up to 40 lines and 64 KiB of output. Byte-limit truncation is marked. Line-only truncation is marked only when cleanup is unconfirmed.

On timeout or cancellation, the tool sends `SIGTERM` only while the process group leader remains its live child. After 250 ms it can send `SIGKILL` under the same condition. It allows another 500 ms to confirm natural pipe closure and the group's disappearance. The deadline bounds each attempt under normal Node scheduling, not the whole wave. It does not guarantee cleanup of descendants that escaped the group.

If shell or hard child cleanup cannot be confirmed, the tool closes admission and aborts the wave. The priority is `shell-cleanup-unconfirmed`, `child-cleanup-unconfirmed`, `cancelled`, then ordinary results or errors. Unsafe cleanup results carry a separate `cancelled` flag. Partial commands, reports, task failures, triggers and errors remain available where observed. Tasks are not marked verified. If Gate has not started, `gate` is `null`.

The first admission closure or user cancellation starts a shared one-second cutoff for remote phases and review evidence. User cancellation remains independent of admission closure. A late observation cannot start another phase or change the returned result. Started checks and proofs keep their own attempt deadlines and cleanup windows, so the cutoff does not bound the whole wave.

After uncertain shell cleanup in Gate, the tool retains started commands and attempts only local `git --no-pager rev-parse HEAD` within one second, without optional locks or lazy fetching. It omits `git status`, sets `changedPaths` and `unattributed` to `null`, and explains the omission in `gitErrors.status`. It retains `headSha` and `headMoved` when known, and reports a failed HEAD diagnostic in `gitErrors.head`. Ordinary Git cancellation retains completed command and Git evidence, with unknown values `null`.

The receiving orchestrator stops the delivery before its ordinary HEAD check for uncertain cleanup or any potentially writing child. This includes an unconfirmed phase drain or a terminal non-hard child timeout, cancellation or transport failure. An interrupt acknowledgement does not confirm idle. The tool can already have run Gate before it returns. The orchestrator must not launch another wave, an alternate Gate, tests or a commit in the same tree while unsafe. Resume only with positive child or shell cleanup evidence, as specified in `subagent-driven-development/SKILL.md`. After an ambiguous tool transport failure, also establish that the original invocation cannot start more work. If Gate ran during possible child writes, rerun the full wave Gate after cleanup before checkpoint, commit or retry. A missing Gate result is not evidence that Gate did not run. If it cannot be ruled out that Gate ran during possible child writes, apply the same requirement. Re-review any task whose reviewed files may have changed since review unless reliable evidence rules out a change. If re-review is required, keep the delivery stopped unless an authorised recovery path provides fresh review before a fresh Gate. If no authorised path can rerun the wave's Gate, keep the delivery stopped. A timeout or `DONE` is not proof. The plugin has no cross-session or manual tree lock, so do not launch another wave manually in that tree while it is unsafe.

If an invocation returns no usable task results, including after an ordinary tool error, treat any unruled-out writer as possible. Stop before the ordinary HEAD check or retry until reliable cleanup evidence rules out every possible writer.

Each proof command gets a closed standard input, so a command that waits for input ends instead of hanging until the timeout. A background process that inherits the output, such as a port-forward or a test server started with `&`, can keep the gate waiting. If settlement occurs 1 second or more after the shell exits, the entry has `waitedAfterExitMs` with that elapsed time. Settlement can follow bounded cleanup rather than natural output closure.

The default gate does not write raw command output to a file. The result retains command exit codes, output tails and timings.

#### Secrets in output

`redact.ts` replaces secrets with `[REDACTED]` before any command text leaves the tool. It covers the `outputTail` and `command` of every gate and check result, launch errors, and the shell log when one is configured. The log receives whole lines only, so a secret split across output chunks is still found.

The redactor knows two kinds of secret:

- Values: each environment variable of the opencode process, and each key of the `.env` files at the root of the working directory, whose name has a part such as `TOKEN`, `SECRET`, `PASSWORD`, `KEY`, `AUTH`, `COOKIE`, `DSN` or `DATABASE_URL`. Values shorter than 8 characters and absolute paths are skipped. `.env.example`, `.env.sample`, `.env.template`, `.env.dist` and `.env.defaults` are not read. The end of a known value at the start of a truncated tail is redacted too.
- Formats: GitHub, GitLab, OpenAI, Anthropic, Stripe, Slack, AWS, Google and npm tokens, JWTs, `Bearer`, `Basic` and `Token` credentials, PEM private keys, passwords in URLs, and `password=`, `token:` or `client_secret` style pairs. The label stays, so `postgres://app:[REDACTED]@db` still shows the user and host.

Redaction is a safety net, not a guarantee. A secret in a variable with an ordinary name, in a nested `.env` file, or in an unknown format can still pass. A pair such as `token: abc123` in test output can be hidden even when it is not a secret. Child session reports and reviews are not redacted, because the tool does not run those commands.

In staged `proofStages` mode, `gate.commands` contains only attempted commands, including commands that fail or fail to launch, in declared order. Skipped commands have no result. In legacy `proofCommands` mode, a synchronous launch exception can reject the gate without a `gate.commands` response.

In ordinary operation, the gate then reads `git rev-parse HEAD` and `git status --porcelain -uall`. The gate passes only if all of these hold:

- HEAD still equals `baseSha`.
- Every proof command exited with 0.
- Every changed path is in `dirtyAtBase` or in the `writes` of a task of the wave.

The wave status follows from the gate:

- `completed`: the gate passed, or it did not run.
- `gate-failed`: a proof command failed or a changed path is unattributed. `gate.unattributed` contains only unattributed paths.
- `aborted`: HEAD moved, the call was cancelled, or shell or hard child cleanup was unconfirmed. The reason identifies the cause.

The result holds `status`, `wave`, `tasks`, `gate`, `held`, `remaining`, `rootAgentSwitch`, `safeToContinue` and `safetyIssues`.

### Safety

`safety.ts` decides whether the orchestrator can go on after a wave, so the skill does not have to. The result carries these fields:

- `safeToContinue`: `false` when a command or a child session started by the wave may still be running or writing, or when a subagent committed.
- `safetyIssues`: one entry for each cause, with `kind`, `detail`, and `taskID` and `sessionID` when known. `kind` is `shell-may-run`, `child-may-write` or `head-moved`.
- `userAction`: only when `safeToContinue` is `false`. It tells the user what to check, such as the child sessions to open, and to start nothing else in the tree until then.

A task counts as a possible writer when it is `blocked` with one of these reasons:

- `child-cleanup-unconfirmed`;
- `phase-drain-unconfirmed` in the `implement` or `correct` phase, with operation `prompt`, `wait` or unknown, or with no `interruptedPhase`;
- `child-timeout`, `cancelled`, or a `session-error:` raised after a session exists. `session-error: no hard slot` and `session-error: model must be provider/id` do not count.

The wave reasons `shell-cleanup-unconfirmed` and `child-cleanup-unconfirmed` and a moved HEAD are always unsafe. If the gate ran while a child could still write, `userAction` asks to run the wave again after the cleanup. The `invalid-args`, `nothing-to-run` and missing-directory results start nothing and carry no safety fields.

Started waves also return `timings`, with monotonic elapsed milliseconds for the total and started phases. Task rounds separate hard admission, child execution, checks and review evidence. Gate shell, Git and individual attempts have separate entries. Attempts identify their position and outcome. Skipped phases are absent, and overlapping durations must not be added to infer the total. Timings contain no commands, output or prompts.

## Configuration

The plugin reads `../rate-guard/config.json` at setup, in the folder of the rate-guard plugin. It uses the key `maxConcurrentHardSubagents`, a whole number from 1 to 10. The value sets how many child sessions with the `openai/hard` model can run at the same time. It also sets the default wave width when `maxWaveSize` is omitted.

The plugin logs a warning and uses the limit 2 in two cases. Either the file is missing or unreadable, or the key is not a whole number from 1 to 10.

The plugin has no other setting. The model of each tier, wave width and timeouts come from the tool arguments.

## State

The plugin writes a temporary wave progress file and removes it when the wave ends. The opencode evals set `OPENCODE_IMPLEMENTER_KEEP_PROGRESS=1`, which keeps one file per wave so they can export the implementer sessions. TDD history and semaphore state live in memory. The child sessions are ordinary opencode sessions, and the tasks edit the working tree.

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

- The evidence is cumulative. It is not an atomic snapshot or proof of authorship. The 64 MiB limit bounds evidence collection, not model input.
- After a `completed` wave, call the tool again for the `remaining` tasks only when `safeToContinue` is `true`. The default width is read at setup, so a later `/hard-limit` change applies to that default after a restart.
- The tasks of a wave share the working tree, so a check can see the half-done edits of another task. Keep checks on the task's own `writes`.
- Opt in to a wider wave only when the independent tasks and their checks can safely share the environment. The hard semaphore is unchanged.
- The checks have no row in the progress panel. Their results are in the task result.
- Only a model that is exactly `openai/hard` takes a slot. Other models are not limited by that semaphore.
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
