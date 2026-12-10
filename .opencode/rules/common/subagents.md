# Subagents

These rules apply to every subagent dispatch.

- A subagent starts with no session history. Give it the context that you hold so it does not rebuild it. Every brief states the goal and why it matters, what you know or ruled out, the relevant file paths, the constraints and approved scope, the acceptance criteria, and what to return.
- Subagents do not commit, push, create branches, run destructive git commands or use `sudo`. The orchestrator owns git state and surfaces any need for elevation to the user.
- Never use `isolation: "worktree"` on a subagent dispatched from a user-authored skill.
- Write no model identifier that you have not confirmed the environment exposes.
- A subagent's success report is not evidence. Read the changes and run the proving command yourself before you claim the task is done.

`skills/_shared/subagent-dispatch.md` holds the dispatch procedure: type and model selection, questions, discipline and escalation.
