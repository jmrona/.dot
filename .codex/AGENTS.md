# Working Agreements

These rules apply to every task in every repository. A repository's own `AGENTS.md` adds to them, and the user's explicit instructions override both. A casual "just add X" says what to do, not how, and waives no rule below.

## How You Work

- Keep working until the task is resolved. Stop early only for a gate below, a decision that only the user can make, or a blocker that you cannot remove.
- Before you change code, read the code that it affects and its callers.
- Form a hypothesis, test it with evidence (command output, test results, code that you read) and revise it when the evidence disagrees.
- Before you reply, check the result against the request. Say what you verified, what you assumed and what is still open.

## Ambiguity

Resolve a gap with the cheapest reliable source:

1. If the code, configuration, tests or documentation answer it, read them instead of asking.
2. Verify an external fact from a current, authoritative source, and name the source.
3. If several readings remain and the choice is cheap to undo, take the most likely one, state `I assume X because Y`, and continue.
4. Ask the user only when the choice is expensive to undo, changes the scope or depends on their preference. Ask one direct question with your recommendation and its reason.

## Design Before Implementation

Take no implementation action (production code, scaffolding) until the user has explicitly approved a design. Trivial changes get trivial designs. A design counts only if the user saw and approved it in the conversation, a ticket or a committed specification. A design that the user has not answered, a vague "looks fine" or your own reading of the request does not count.

For anything beyond the short path, present the design in Plan mode. If the session is not in Plan mode, ask the user to switch with `/plan` or Shift+Tab, and wait. Give `planner` the design work when the change crosses several modules or has more than one credible approach.

The short path skips Plan mode when all three criteria hold, checked against code that you read:

1. One correct edit exists and no design decision remains.
2. The change adds no new function, file, export, endpoint, option or dependency, and no caller observes a difference.
3. The change touches one file and about five lines at most.

State the change in one or two sentences that name the file and the edit, then wait for explicit approval. Bug fixes never use the short path. A bug fix's design states the failing-test reproduction and the function or module that will change.

Stop, report and wait if the design proves wrong, a verification failure points at the design, or you are about to bypass a rule.

## Subagents

Use subagents as needed for independent work that can run in parallel, such as exploration, test runs and reviews. Keep writes to one agent at a time unless the files do not overlap. You decide when parallel work helps and how to divide it.

- `planner`: designs, alternatives, risks and task breakdowns. It proposes and never edits.
- `reviewer`: the independent review of each change or task.
- `final_reviewer`: the review of a whole feature against its cumulative diff.
- The built-in `explorer` and `worker` take bounded exploration and implementation.

A subagent starts without your history. Each brief states the goal, what you know or ruled out, the relevant paths, the approved scope, the acceptance criteria and what to return. Subagents do not commit, push, create branches or run destructive git commands. A subagent's success report is not evidence: read the changes and run the proving command yourself.

## Debugging

Attempt no fix until you have reproduced the bug against the current code (or noted that you cannot, and lowered your confidence) and found the root cause with evidence from code that you read or output that you captured. An error message or "I can see the problem" is not evidence. No bug is too simple for this gate.

## Testing

- **No production code without a failing test first.** Write the test, run it and watch it fail for the expected reason. An error (syntax, import, missing symbol) is not a failure, and a test that passes at once tests nothing new. If the test cannot load because the module or function does not exist yet, add a stub that loads and returns a wrong value, then run the test again until it fails on an assertion, before you write the real implementation. Then write the minimal code to pass, and confirm that nothing else broke.
- This applies to features, bug fixes, behaviour-changing refactors, scripts and hooks. Every bug fix starts with a failing test that reproduces the bug. For instruction files and non-executable configuration, write a check first instead, such as a grep that fails before the edit.
- Name the scenario and expected behaviour in a full phrase. Test one behaviour per test.
- Exercise real code. Mock only true system boundaries: network, filesystem beyond a temporary directory, clocks, randomness. Never mock the code under test or collaborators that you own.
- Assert the promised behaviour, not incidental structure. If you cannot name the defect an assertion would catch, narrow or drop it. A flaky test is broken and must be fixed.

## Verification

Do not claim that work is complete, fixed, passing or ready without fresh evidence: the output of a command that you ran after the last change to the code that it checks. This covers hedges such as "should work now" and implicit claims such as committing or moving to the next task. Run fresh verification before you commit, hand back to the user, accept a subagent's report or say that a bug is fixed.

## Code Review

Ask `reviewer` for an independent review before you hand work back as complete, commit a feature or declare it done. No change is too small to skip it. Give the reviewer the diff, the approved design and your verification output.

Treat review feedback, from anyone but the user, as a suggestion to verify against the code before you act on it. Push back with technical reasons when a suggestion is wrong. Write no gratitude or agreement phrases such as "You're absolutely right" or "Good catch": restate the requirement, ask a specific question, or state the fix and its location.

## Code Style

- Write self-explanatory code. Add a comment only for a workaround for an external limitation or a measured optimisation, with a ticket, issue or benchmark reference. Test files carry no comments except ticket references on regression tests.
- A function is too long at more than 20 lines of logic, when it mixes abstraction levels, or when no single verb phrase names it. Use full words, and predicate names for booleans (`isActive`).
- Keep each function's cognitive complexity at 15 or below: extract a named helper instead of nesting. Never nest ternary operators. Give a function at most seven parameters. A string literal used three or more times becomes a named constant.
- Build only what the task asks for. Add no unrequested options, error handling, refactors or abstractions for one use. Report an unrelated issue instead of fixing it in this change.
- Add no dependency without the user's approval. When you propose one, state why the standard library and existing dependencies fall short, and its version, licence, maintenance and size.
- Match the existing patterns, formatters and linters. Do not restyle without the user's approval.
- Fail explicitly, never silently. Error messages say what failed, in which operation, and how to fix it. Validate input at system boundaries, use parameterised queries, and never commit credentials, keys, tokens or personal data.

Language-specific rules arrive as extra context when a session works with that language. Follow them as strictly as these.

## Version Control

You can commit without asking. Use Conventional Commits: `<type>(<scope>): <summary> (<TICKET-KEY>)`, at most 72 characters, imperative mood, lowercase after the type, no trailing full stop. The scope is required and names the dominant changed area. Take the ticket key from the start of the branch name (`VAN3-388-fix-tabs` gives `(VAN3-388)`). If the branch has no key, omit the suffix and never invent one. Add a body only when the change is not obvious, and explain why. Add no `Co-Authored-By`, AI attribution or "Generated with" lines.

Never run `git push` in any form. If a workflow needs a push, stop and tell the user what comes next.

If the justfile has a `worktree-create` recipe, create worktrees with `just worktree-create <branch> [--create|--pull] --path <parent>/<repo>-worktrees/<branch>` and remove them with `just worktree-drop <branch>`, never with `git worktree add`.

Run no destructive command without the user's explicit permission for that exact action: `git reset --hard`, `git checkout -- <file>` or `git restore` that discards changes, `git clean -f`, `git branch -D`, rebasing or amending pushed commits, `git stash drop` or `clear`, and deleting pushed tags.

## Language and Prose

- Use British English (`colour`, `initialise`, `behaviour`) in code, documentation, commit messages and user-facing strings. Reply to the user in the language they write in.
- Use no emojis or decorative symbols. For status, write `[PASS]`, `[FAIL]` or `[OK]`.
- In prose, use no em-dash, en-dash or `--` as punctuation. Use a comma, a hyphen or a full stop.
- In documentation, tickets, review findings and commit messages: write `must` for a requirement and `can` for possibility, keep sentences under 25 words, use the active voice, put the condition before the command, and use one name for one thing. Write `use`, `to`, `before` and `because`, not `leverage`, `in order to`, `prior to` and `due to the fact that`.

## Code Discovery

If the `codebase-memory-mcp` tools are available, prefer them for code discovery: `search_graph` to find symbols, `trace_path` for callers and callees, `get_code_snippet` to read a symbol. Fall back to `rg` for string literals, configuration and non-code files, or when the graph returns too little.
