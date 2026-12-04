# Skills

## Mandatory Skill Usage

You **MUST** use a skill when its description clearly matches the task at hand. Skills are required workflow steps, not optional suggestions. Invoke a matching skill before you ask a question, propose a plan, edit a file, or dispatch a subagent. You can read code and files first to find out which skill applies.

## When a Skill Applies

Invoke a skill when its description matches the task, or when another rule names it as a mandatory pairing. If you are unsure whether a skill fits, read its description and decide. Do not invoke every skill that is loosely related, because each one costs attention that the task needs.

Do not skip a skill that matches. "I remember what it says" is not a reason to skip it, because skills change. The short path in `workflow.md` waives only the `brainstorming` router, not any other skill.

## Skill Discovery

You **MUST** check the available skill list before beginning any task. The skill list is provided in your session context; you do not need to search for it. If you are unsure whether a relevant skill exists, the default is to check, not to assume.

You **MUST NOT** proceed with a manual approach when a skill covers the same workflow. "Manual approach" includes: writing your own procedure, copying a procedure from memory, or improvising based on general knowledge.

## Invoking Skills

You **MUST** invoke skills via the skill. You **MUST NOT** use the read tool to open a skill file. Skills evolve; the skill loads the current version, a read call loads whatever is on disk out of band and bypasses the skill harness.

Once a skill is invoked in a conversation, its content is in context, and you do not need to re-invoke it for the same task. Different tasks in the same conversation may require the same skill to be re-read if the context has drifted significantly, but this is a judgement call, not a requirement.

## Skill Check Comes Before Decisions

Do the skill check before any of these:

- Asking the user a clarifying question
- Proposing a plan or approach
- Writing any code or editing any file
- Dispatching a subagent

You can read project files and search the codebase before the skill check, to find out which skill applies. Clarifying questions are themselves tasks, and a skill can govern how to ask them. For example, `brainstorming` covers intent-gathering.

## Skill Priority

When more than one skill could apply, you **MUST** invoke them in this order:

1. **Entry skills first**: `brainstorming` (before any code edit, unless the short path in `workflow.md` applies), `debugging` (when the task is "something is broken"), `work-on-ticket` (when the user references a ticket). These determine *what* you are doing.
2. **Process skills second**: `complexity-triage`, `verification-before-completion`. These determine *how* to approach the work.
3. **Implementation skills third**: `subagent-driven-development`, `fast-path-implementation`, `test-driven-development`, `dispatching-parallel-agents`, and domain-specific skills. These guide execution.
4. **Review skills fourth**: `requesting-code-review`, `receiving-code-review`. These run before completion claims.

Specific mandatory pairings. Each pairing names a trigger and its skill, and the rule file that is named holds the details:

- **Before any code edit**: `brainstorming`, unless the short path in `workflow.md` applies. If the design input has `Source: work-on-ticket` and a `Mode:` line, the user already chose the mode in `work-on-ticket`, and the router does not ask again.
- **Before writing implementation code for a feature or non-trivial change**: `test-driven-development`. This does not apply to one-line bug fixes (those go through `debugging` first), typo corrections, or edits to non-code files.
- **Before any debugging or fix work**: `debugging`. The hard gate in `debugging.md` applies whether or not the skill runs.
- **Before claiming work is complete**: `requesting-code-review` followed by `verification-before-completion`. In orchestrated work through `subagent-driven-development`, that skill invokes `requesting-code-review` itself at the end of the feature against the cumulative diff. Do not invoke it again.
- **Before asserting that something passes, works, or is ready**: `verification-before-completion`.

## Explanatory Skills

The skills that answer "help me understand X" overlap by design, so their boundaries are set here rather than left to the wording of each skill's description. When a request is conceptual — the user wants understanding, not a code change — you **MUST** resolve it against this table before responding:

| Request                                                                   | Skill                                       |
|---------------------------------------------------------------------------|---------------------------------------------|
| The user wants to learn a concept: "explain X", "what is X", "que es X", "how does X work", "why is it built this way", "what's the difference between X and Y" | `explain` (default) |
| The user explicitly asks for something short: "brief version", "one line", "just the gist", "resumelo" | `explain` (concise answer) |
| Another skill needs a self-contained definition mid-task                   | `explain`                   |
| The user wants to *implement* a ticket with guidance rather than understand a concept | `ticket-coach`                    |
| A diagram is explicitly requested **and** the surface renders inline       | `visual-explainer`                          |
| The user runs `/tour`, or explicitly asks for a "tour" or "walkthrough" of the code | `code-tour`              |

`explain` is the default for conceptual requests, including explicit requests for brevity. Honour brevity within the `explain` method rather than choosing another skill.

`code-tour` is the one skill in this table that is **explicitly invoked only**, and it is the one exception to the 1% rule above. Ambiguity resolves *against* it: a broad question like "how does this repository work" or "help me understand the architecture" is `explain`, not a tour, because a tour is an expensive multi-step interaction the user did not ask for. Only `/tour`, or the words tour or walkthrough (in whichever language the user is writing), select it. Conversely, once one of those is present, `code-tour` wins over `explain` outright.

### When to Answer Directly

Use `explain` when the user wants to understand a concept. Answer directly when a short factual question comes up inside a task. For example, the user asks which file defines a function. Do not route that through `explain`.

For `explain` requests, the parent resolves `cognitive-profile`'s FLOW C and delegates the complete brief to the native utility as the skill describes. The parent relays the utility's explanation unedited and handles any later onboarding flow.

## Instruction Priority

When instructions from different sources conflict, you **MUST** resolve them in this order, highest first:

1. **The user's explicit instructions** in the current conversation, in `CLAUDE.md`, in `AGENTS.md`, or in any file the user has pointed to as authoritative
2. **Rules and skills in this repository** (`rules/common/*.md`, `rules/<lang>/*.md`, and `skills/*`)
3. **Default system behaviour**

If the user says "do not use TDD on this file" and a skill says "always use TDD", the user wins. The user is in control. You **MUST NOT** invoke a skill to override an explicit user instruction.

This does **not** mean a casual phrasing like "just add X" overrides workflow skills. User instructions say *what* to do; skills say *how* to do it. "Add a new endpoint" does not waive `brainstorming`, `test-driven-development`, or `verification-before-completion`. The right way for a user to bypass full structured brainstorming is to invoke `brainstorming` and pick the skip option, not to ask Claude to skip the router. Only an explicit, scoped opt-out from the user ("skip TDD for this prototype", "no router for this one-character typo") waives a workflow skill, and you **MUST** confirm the opt-out before acting on it. The short path in `workflow.md` is a separate waiver of the router only, and the user still approves the change statement.

## Subagent Exemption

Subagents dispatched for a specific task **MUST NOT** run the skill-discovery scan on their dispatch prompt. Subagents execute the task they were dispatched with, using the context, constraints, and procedures the orchestrator has provided. The orchestrator owns skill invocation; subagents follow the dispatch spec.

If a subagent dispatch prompt directly instructs the subagent to use a specific skill, the subagent **MUST** invoke that skill. Otherwise, the subagent proceeds with the task as given.

## Judgement

Skills encode proven workflows and quality gates, so do not bypass a skill that matches the task. Do not invoke skills that do not match, either. A skill check that runs on every turn takes the reasoning that the task needs.
