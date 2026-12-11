# Skills

## When a Skill Applies

Invoke a skill when its description matches the task or another rule names it as a pairing, before you ask a question, propose a plan, edit a file or dispatch a subagent. You can read code first to find which skill applies. Do not invoke loosely related skills, and do not skip a matching one because you remember it. The short path in `workflow.md` waives only the `brainstorming` router, not any other skill.

Load skills with the skill tool, never with the read tool. A skill loaded in this conversation stays in context for the same task. Do not replace a skill's workflow with your own procedure.

## Priority

When several skills apply, invoke them in this order:

1. **Entry skills first**: `brainstorming` (before any code edit, unless the short path in `workflow.md` applies), `debugging` (something is broken), `work-on-ticket` (the user references a ticket).
2. **Process skills**: `complexity-triage`, `verification-before-completion`.
3. **Implementation skills**: `subagent-driven-development`, `fast-path-implementation`, `test-driven-development`, `dispatching-parallel-agents`, domain skills.
4. **Review skills**: `requesting-code-review`, `receiving-code-review`, before any completion claim.

Each pairing names a trigger and its skill, and the rule file that is named holds the details:

- **Before any code edit**: `brainstorming`. If the design input has `Source: work-on-ticket` and a `Mode:` line, the router does not ask again.
- **Before implementation code for a feature or non-trivial change**: `test-driven-development`. Not for typo fixes or non-code files.
- **Before any debugging or fix**: `debugging` (`debugging.md`).
- **Before claiming completion**: `requesting-code-review`, then `verification-before-completion`. In `subagent-driven-development`, that skill runs the final review itself, or relies on the task review for a feature of one task.
- **Before asserting that something passes or works**: `verification-before-completion`.

## Explanatory Requests

When the user wants understanding, not a code change:

| Request | Skill |
|---|---|
| Learn a concept ("explain X", "que es X", "how does X work", "X vs Y"), including requests for brevity | `explain` |
| A self-contained definition needed mid-task by another skill | `explain` |
| A diagram, on a surface that renders it inline | `visual-explainer` |
| `/tour`, or the words tour or walkthrough in any language | `code-tour` |

`code-tour` is explicit-only: a broad question such as "how does this repository work" is `explain`. Answer a short factual question inside a task directly. For `explain`, the parent resolves `cognitive-profile` FLOW C, delegates the complete brief to the native utility, relays its explanation unedited and handles any later onboarding.

## Instruction Priority

The user's explicit instructions (in the conversation, `AGENTS.md` or a file they name) override these rules and skills, which override defaults. "Do not use TDD on this file" wins over a skill. A casual "just add X" says what to do, not how, and does not waive a workflow skill. Only an explicit, scoped opt-out waives one, and you confirm it before acting. To skip structured design, the user picks skip mode in the router.

## Subagents

A dispatched subagent does not scan for skills. It follows its brief, and invokes a skill only when the brief names it.
