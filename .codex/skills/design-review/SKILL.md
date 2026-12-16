---
name: design-review
description: "Reviews a consolidated design or plan for completeness, consistency, clarity, scope and YAGNI through the reviewer subagent before implementation, iterating until approved or escalated."
---

# Design Review

Runs a holistic review, passes over a consolidated design summary, catches issues that incremental approval missed, and either returns an approved design or escalates after the iteration budget is exhausted.

For the rule that no implementation may begin until a design has been approved, see the Design Before Implementation rules in your global AGENTS.md. For the context-isolation rule on dispatching the reviewer subagent, see the Subagents rules in your global AGENTS.md. Read `../_shared/subagent-dispatch.md` before the first dispatch.

Use it on a design or plan that you or `planner` produced, for example in Plan mode, before the user approves it, or when the user asks for a design review.

## Preconditions

This skill **MUST NOT** be invoked until the caller has produced a consolidated design summary as a single block of text covering goal, architecture, components, interfaces, data flow, error handling, and testing strategy. Reviewing a design that lives only in conversation history is forbidden because the reviewer must receive the design text directly and **MUST NOT** inherit session context.

## Procedure

1. **Confirm the summary is consolidated.** If the caller has not produced a single design summary block, stop and tell the caller to consolidate before invoking this skill.
2. **Dispatch the reviewer.** Spawn `reviewer` with the prompt in `design-reviewer-prompt.md` and wait for its result, because review is a dependent step. Paste the full consolidated design summary into the prompt and do not pass session history. Paste the original user request verbatim above the design summary, split into numbered requirements (`S1`, `S2`, ...). If the summary already starts with the numbered request, paste that block once. The reviewer is read-only: it does not edit files, start other agents or ask the human. If `reviewer` is unavailable, report `BLOCKED`.
3. **Read the reviewer's status.**
   - **Approved**: return the design summary unchanged to the caller. Done.
   - **Issues Found**: extract each issue, decide whether the fix is a wording change, a missing section, or a substantive design change.
4. **Revise the summary.** Make wording or formatting fixes yourself. For a substantive design revision, draft it yourself when it is small and local. When it crosses several modules or has more than one credible approach, send the reviewer findings, the full summary and the approved context to `planner`, which returns proposed revisions and questions and decides nothing for the user. In both cases, take decisions to the user, then scope-check the revision against the approved context. Flag every substantive change to the user before continuing; do not add an unapproved requirement.
5. **Re-dispatch.** Run the reviewer again against the updated summary.
6. **Iteration budget.** Maximum three reviewer dispatches. If the third dispatch still returns issues, **STOP** and surface the remaining issues plus the current summary to the caller. The caller decides whether to escalate to the human partner.
7. **Return the approved summary.** When a dispatch returns Approved, return the (possibly updated) design summary text to the caller along with a one-line note recording how many iterations the review took and whether any substantive changes were made.

## What the Reviewer Checks

| Category     | What to look for                                                               |
|--------------|--------------------------------------------------------------------------------|
| Completeness | Gaps, undefined behaviour, missing components, unanswered questions            |
| Consistency  | Contradictions between sections, conflicting requirements                      |
| Clarity      | Requirements ambiguous enough that someone could build the wrong thing         |
| Scope        | Focused enough for a single plan, not covering multiple independent subsystems |
| YAGNI        | Unrequested features, over-engineering, unnecessary complexity                 |
| Traceability | Every design element cites an S# or is marked derived with its reason; every S# is covered |

## Calibration

The reviewer **MUST** only flag issues that would cause real problems during implementation planning. A missing component, a contradiction, or a requirement so ambiguous it could be interpreted two different ways are issues. Minor wording improvements, stylistic preferences, and "sections less detailed than others" are not.

The full prompt with calibration language and output format lives in `design-reviewer-prompt.md`.

## Worked Example

The design for a new ingest pipeline has been consolidated in Plan mode, and this skill runs before the user approves it.

- **Iteration 1**: the reviewer flags that error handling for malformed upstream records is unspecified and that an `IngestWorker` interface is unclear. You send the findings, the summary and the approved context to `planner`. It returns a proposed revision and names the decision that needs approval; it does not invent a dead-letter queue or another unapproved behaviour. You take the decision to the user, update the summary after approval, flag the substantive change and check it against the agreed scope.
- **Iteration 2**: you send the updated summary to a new `reviewer`. The reviewer returns Approved with one advisory recommendation about consistent terminology; the approved summary and substantive-change note go back to the caller.

## Completion Gate

You **MUST NOT** return Approved to the caller unless the most recent reviewer dispatch in this invocation returned Approved. A previous Approved from earlier in the session, or your own belief that the issues are minor, does not count.

## Common Mistakes

| Mistake                                                  | Why it is wrong                                                                                                                   |
|----------------------------------------------------------|-----------------------------------------------------------------------------------------------------------------------------------|
| Passing session history to the reviewer                  | Violates context isolation. The reviewer must read only the design summary, otherwise it grades the conversation, not the design. |
| Skipping the dispatch and reviewing the summary yourself | The orchestrator's perspective is not a fresh review. The whole point is the second pair of eyes.                                 |
| Continuing past three iterations                         | The budget exists to prevent endless polish loops. Past three, the caller and the human need to decide whether to redesign.       |
| Treating advisory recommendations as blockers            | Recommendations are advisory. Only Issues block.                                                                                  |
| Returning Approved without re-dispatching after fixes    | The Approved status must come from a reviewer run against the updated summary, not the original.                                  |
