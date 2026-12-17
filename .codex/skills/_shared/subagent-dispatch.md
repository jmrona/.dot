# Subagent Dispatch - Procedural Rules

These rules apply when a skill tells you to hand part of its work to a subagent. They add procedure to the Subagents rules in your global AGENTS.md, which bind whether or not a skill runs. Read this file before the first dispatch that a skill asks for: `debugging`, `requesting-code-review`, `design-review` and `test-driven-development` do.

Outside these skill steps, you decide yourself whether a subagent helps. These rules do not ask for more subagents than the work needs.

## Which Agent

Spawn the custom agent that the skill names. Each one carries its own model and instructions, so do not override its model or reasoning effort unless the user asks.

| Agent            | Use                                                                                    |
|------------------|----------------------------------------------------------------------------------------|
| `reviewer`       | Every independent review: a change, a task, a test audit or a design summary.         |
| `final_reviewer` | The review of a whole feature against its cumulative diff, after the per-task reviews. |
| `planner`        | Substantive design work: alternatives, risks, a revised design or a task breakdown.    |
| `explorer`       | Bounded, read-only evidence gathering, such as one debugging hypothesis.               |
| `worker`         | Bounded implementation of an approved task, when you choose to delegate it.            |

If the named agent is not available, stop and tell the user that the run is `BLOCKED`, and why. Do not substitute another agent, and do not do the agent's independent review yourself, unless the user explicitly allows it. Report such a review as a self-review.

## The Brief

A subagent starts without your conversation. Put everything it needs into the message that spawns it: the goal, the filled prompt template that the skill names, the relevant paths, the diff or design text, the approved scope, the verification output and what to return. Never send your session history in place of a brief.

Tell the subagent what it must not do: edit files when its job is to read, commit, push, create branches, run destructive commands, start other agents or ask the user. It returns questions and evidence to you instead.

## Waiting and Following Up

A step that depends on the result waits for it. Run independent subagents in parallel only when the skill allows it, and wait for all of them before you combine their results.

If a subagent returns `NEEDS_CONTEXT` or a question, answer it from what you know, or ask the user yourself. Then send the answer to the same subagent thread, so that it keeps its own context. Do not start a new subagent for the same job unless that thread has closed. Close a subagent thread once you have its result.

## After the Result

A subagent's report is a claim, not evidence. Read the files that it changed and run the proving command yourself, as the Verification rules in your global AGENTS.md require.

When you orchestrate reviews, you **MUST NOT**:

- Skip a review that the skill requires, or replace it with the implementer's own check.
- Accept "close enough" on the spec. If the reviewer found issues, the work is not done.
- Move on while a Critical or Important finding is unfixed.
- Retry a failed subagent with the same brief. Change the context, narrow the scope or ask the user first.

If a subagent reports `BLOCKED`, `NEEDS_CONTEXT` or an unexpected difficulty, never hide it and never report the task as done. Give it what it needs, narrow the task, or stop and tell the user.

If a spawn fails because the provider is rate-limiting, wait about a minute and send the same request again, at most three times. If it still fails, stop with `BLOCKED` and quote the error to the user.
