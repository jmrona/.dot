---
name: requesting-code-review
description: Use to request an independent review of a change or git range from the reviewer subagent, or of a whole feature from final_reviewer.
---

# Requesting Code Review

The iron-law rules (when reviews are mandatory, forbidden response phrases) live in the Code Review rules in your global AGENTS.md. The procedural rules that bind once a review skill is running (verify before acting, severity discipline, when to push back, GitHub inline reply procedure) live in `../_shared/code-review.md`. Subagent iron-law rules live in the Subagents rules in your global AGENTS.md and the dispatch procedure rules live in `../_shared/subagent-dispatch.md`. This skill is the procedure that dispatches a reviewer.

Before running the procedure below, you **MUST** read `../_shared/code-review.md` and `../_shared/subagent-dispatch.md` using the Read tool if you have not already read them in this session.

## Procedure

If `git rev-parse --is-inside-work-tree` fails, the working directory is not a git repository. In that case you **MUST** follow `../_shared/no-git-flow.md` in place of every git step in this skill.

1. **Identify the review range.** Capture the base and head commits of the work to review:

   ```bash
   BASE_SHA=$(git rev-parse HEAD~1)
   HEAD_SHA=$(git rev-parse HEAD)
   ```

   For a task inside larger work, `BASE_SHA` is the commit at the start of the task. For a whole feature, it is the commit before the feature's first change. For uncommitted work, review `git diff HEAD` and say so in the brief.

2. **Select the reviewer.** Use `reviewer` for a change or a task. Use `final_reviewer` for a whole feature that had per-task reviews, against its cumulative diff. For a design, use the `design-review` skill instead. If the agent is unavailable, report `BLOCKED`; do not substitute silently.

3. **Fill the template.** Open `reviewer-prompt.md` in this skill directory and populate:

   - `{WHAT_WAS_IMPLEMENTED}`: a one-line description of what the change builds
   - `{DESCRIPTION}`: a short paragraph of what the change builds and the design decisions that matter for review
   - `{PLAN_REFERENCE}`: a pointer to the approved design, ticket, or plan the work is delivering against
   - `{BASE_SHA}` and `{HEAD_SHA}`: the commits from step 1

   Supply the complete relevant diff, the verification output you ran, and the applicable review checklist. The reviewer is read-only. It can run read-only commands to confirm a finding, but give it the diff anyway so that it reviews what you mean.

4. **Dispatch.** Spawn the selected agent with the filled template as its brief, as `../_shared/subagent-dispatch.md` describes, and wait for its result. Do not override its model. The reviewer reads the supplied diff, the relevant files, the evidence and the checklist; it does not edit files or start another review.

5. **Act on the output.** Process the reviewer's findings through `receiving-code-review` and apply the severity discipline in `../_shared/code-review.md`: fix Critical before anything else, fix Important before the next task or merge, log Minor for later.

## Worked Example

You have just completed Task 2 of an approved plan: adding verification and repair functions for a conversation index.

```bash
BASE_SHA=$(git log --grep="Task 1" --format=%H -n 1)
HEAD_SHA=$(git rev-parse HEAD)
```

Spawn `reviewer` with the filled template, the complete diff and the verification evidence:

- `{WHAT_WAS_IMPLEMENTED}`: Verification and repair functions for the conversation index
- `{DESCRIPTION}`: Added `verifyIndex()` and `repairIndex()` covering four issue types: missing entries, stale entries, hash mismatches, and orphaned files. Repair is idempotent and logs every action.
- `{PLAN_REFERENCE}`: Task 2 of the deployment plan in the approved design
- `{BASE_SHA}`: `a7981ec`
- `{HEAD_SHA}`: `3df7661`

The reviewer returns:

- Strengths: clean separation, real tests, no mocks of code under test
- Important: no progress indicators on long repair runs
- Minor: magic number (100) for the reporting interval
- Assessment: ready to proceed with Important fixed

Fix the Important issue, leave the Minor one logged, then move to Task 3. Do not proceed while the Important issue is unfixed (see `../_shared/code-review.md`).

## Template

The full reviewer prompt template lives at `reviewer-prompt.md`. Keep the template's placeholders in sync with the list in step 3 when editing either file.
