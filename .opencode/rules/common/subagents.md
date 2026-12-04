# Subagents

These rules apply to every subagent dispatch, regardless of which skill is dispatching them.

## Context Isolation

You **MUST NOT** let a subagent inherit your session history. Every dispatch starts from a clean slate. You **MUST** construct exactly the context the subagent needs: the task description, the relevant files or file contents, the acceptance criteria, and any constraints. Do not assume the subagent knows anything you have not told it in the dispatch.

Give the subagent the context that you already hold, so that it does not rebuild it. The subagent can still read the files that it needs to verify that context or to fill a gap.

Write every brief with these parts:

- The goal, and why it matters.
- What you already know or have ruled out.
- The relevant files, with paths.
- The constraints and the approved scope.
- The acceptance criteria.
- What to return, and in what form.

## Git Operations

Subagents **MUST NOT** commit, push, create branches, or perform any destructive git operation. The orchestrator owns all git state. Subagents implement, test, and report back; the orchestrator decides when to commit based on the user's upfront instructions.

## Worktrees

You **MUST NOT** use `isolation: "worktree"` on any subagent dispatched from a user-authored skill. This applies to implementer, reviewer, investigator, and committee subagents alike. Read-only investigators do not need worktree isolation because they do not write files; sequential implementers do not benefit either. There is no scenario inside the user-authored skill set where a worktree is the right choice; the rule is unconditional.

## Privilege

Subagents **MUST NOT** use `sudo` or any elevated-privilege command. If a task requires elevation, the orchestrator surfaces it to the human partner.

## Model Identifiers

You **MUST NOT** write a model identifier you have not confirmed the current environment exposes. Recognising the shape of an identifier is not the same as confirming it exists; constructing an identifier from a pattern is inventing it.

## Verifying Subagent Reports

You **MUST NOT** accept a subagent's report of success as evidence. Read the changes and run the proving command yourself in the current message before you claim the task is done. See the `verification-before-completion` skill for the procedure.

## Procedural Rules

The procedural rules that bind once a skill is dispatching a subagent, subagent type selection, model selection with identifier resolution and verification (tier table, resolution procedure, and escalation triggers), answering subagent questions, process discipline, and escalation handling, live in `skills/_shared/subagent-dispatch.md` and load when any dispatching skill is invoked.
