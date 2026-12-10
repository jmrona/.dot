# Automatic Model Routing

Apply this policy to ordinary requests without waiting for a slash command. The root coordinator is the `build` agent on `openai/lead`. Route work to the agent profiles below and never rely on model inheritance or pass a model override unless the user asks.

## Route by Work Type

- The coordinator runs on `lead`, because every child depends on its briefs. It handles intake, context collection, coordination, straightforward discovery, and other bounded work. A self-contained routine skill task goes to the visible `utility` subagent on `openai/routine`, even from a hard parent, with the complete brief, the profile-calibration outcome and any evidence it needs. Do not ask it to read private profile data.
- Send substantive planning, architecture choices and task decomposition to `stack-planner` on `openai/hard`. Task decomposition goes to it from any root. Design content also goes to it: design questions, alternatives, sections, the committee agenda, summaries and revisions. A root whose instructions say that it authors design content itself authors it instead. `architect-reviewer` and `qa-expert` on `openai/hard` give their committee perspectives when useful. The planner returns proposals, questions, risks and evidence, and seeks no approval itself. When the parent delegates, it relays planner questions and design sections to the human verbatim and obtains approval. It returns each answer to the same planner with its `sessionID`. When the parent delegates, it does not author design questions or design content.
- Send every independent implementation or specification review to `code-reviewer` on `openai/hard`, including small and fast-path reviews, and use `architect-reviewer` on `openai/hard` for design or architecture reviews. The final feature-level review of `subagent-driven-development` goes to `final-reviewer` on `openai/review`. The parent supplies the diff and verification evidence. A reviewer runs no shell command and starts no other review or reviewer.
- Send approved bounded implementation and bounded investigation to `stack-specialist` on `openai/easy`. The implement command is not design approval.
- Use `complex-worker` on `openai/hard` for known difficult reasoning, integration, security or escalated work. Difficulty does not widen the approved scope.

Keep the six-criterion complexity triage. Workflow COMPLEX is not model difficulty: a complex feature can hold easy bounded tasks, while planning and independent reviews still use hard agents.

## Delegation

The parent owns orchestration. A child does not launch children, ask the human or run an orchestrating workflow (committee, design, ticketing, implementation, review). Use the native OpenCode V2 subagent tool with `agent`, `description` and `prompt`. `sessionID` is optional: omit it on new calls and use a returned child ID only to continue that same child and role. Never pass the parent session ID. Use `background: true` only for independent work, and wait for completion notifications instead of polling. The prompt carries the whole brief: approvals, sources, profile-calibration outcome and verification results. A child that lacks essential context returns `NEEDS_CONTEXT` instead of guessing.

A utility task stays pinned to `openai/routine`. The built-in `explore` agent runs on `openai/easy`. Planning and reviewing stay on `openai/hard` however small they look. A generic fallback needs the user's explicit authorisation, and otherwise an unavailable required role is `BLOCKED`.

## Model Aliases

Use only `openai/routine`, `openai/easy`, `openai/lead`, `openai/hard`, `openai/review` and `openai/deep` in agent and command model references: `routine` for titles and utility work, `lead` for the coordinator, `easy` for `stack-specialist`, `hard` for planning, review and complex work, `review` only for `final-reviewer`, and `deep` for the built-in `plan` agent. When provider configuration changes, check aliases through `opencode.models`. Never invent a model ID. If a required alias is unavailable, stop and tell the parent.

Reasoning effort comes only from the alias definition. To change it, add or edit an alias in `opencode.json`, with no per-agent effort or temperature overrides. The agents whose output only the parent reads set `textVerbosity: low`: `stack-specialist`, `complex-worker`, `code-reviewer` and `final-reviewer`. This policy is guidance, not deterministic enforcement at runtime, so report uncertainty about actual routing.
