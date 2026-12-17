---
name: debugging
description: "Use for bugs, errors, failing tests or anything not working: reproduce, find the root cause, then make a minimal verified fix."
---

# Debugging

The iron-law rules (the Hard Gate, Evidence Over Intuition, and the bug-fixes-still-need-tests-and-verification cross-references) live in the Debugging rules in your global AGENTS.md and load on every session. The procedural rules that bind once this skill is running (scope discipline, the re-focus rule, the investigation budget, root cause vs symptom, the minimal fix principle, the rationalisation table) live in `RULES.md` alongside this file. The bug-fix TDD rule lives in the Testing rules in your global AGENTS.md. The post-fix verification gate lives in the Verification rules in your global AGENTS.md. This skill is the 7-phase procedure that produces the evidence and the fix those rules require.

Before running the procedure below, you **MUST** read `RULES.md` (sibling file in this skill directory) and `../_shared/subagent-dispatch.md` (this skill may dispatch an investigator subagent) using the Read tool if you have not already read them in this session. The procedure below assumes those rules are in your context.

**Precondition**: the user has reported something not working, pasted an error, reported a failing test, or described behaviour differing from what was intended. If you are unsure whether the report is a bug or a feature request, clarify during Phase 1.

## Mode Selection

At the start of the investigation, select the mode. If the user has not indicated a preference, pick based on context. If unclear, default to **Collaborative**.

| Mode              | When                                                                           | User involvement                                          |
|-------------------|--------------------------------------------------------------------------------|-----------------------------------------------------------|
| **Collaborative** | User has domain knowledge, complex system, or wants to guide the investigation | High: user helps direct each phase                        |
| **Guided**        | User wants to understand the debugging process, learning context               | High: you explain the reasoning behind each step          |
| **Autonomous**    | User wants the fix; clear error; well-tested codebase                          | Low: you investigate independently and present findings   |

## The Seven Phases

You own and run the complete investigation workflow, all user questions, root-cause decisions, and approval gates. Investigators only gather bounded evidence for a specific question; they never take over the debugging workflow or a fix.

Run the phases in order. You **MUST NOT** skip a phase, and you **MUST NOT** reorder them.

### Phase 1: Understand the Problem

Before touching code, establish:

- **Expected behaviour**: what should happen?
- **Actual behaviour**: what happens instead?
- **Trigger conditions**: when does it happen? Always, or only under specific conditions?
- **Recency**: when did it last work? What changed since then?

If the bug report is ambiguous, ask clarifying questions. Do not guess at what "broken" means.

In **Guided mode**, explain why each question matters for narrowing the search space.

### Phase 2: Reproduce

Run the failing scenario and observe the actual output:

- Run the failing test, command, or user action
- Capture the exact error output, stack trace, or incorrect behaviour
- Confirm the bug exists in the current state of the code

If reproduction fails, check whether the environment matches (dependencies, config, data), ask the user for reproduction steps, and apply the Reproduction Is Non-Negotiable rule in `RULES.md` if the bug is truly non-reproducible.

In **Guided mode**, explain why reproduction matters: without it, you cannot verify that any fix works.

### Phase 3: Gather Scoped Evidence

Apply the Scope Discipline in `RULES.md`. The initial-scope allowlist and the explicit prohibitions on wider reading are the rules; this phase is where they bite.

You may hand bounded evidence gathering to `explorer` in any mode, with `investigator-prompt.md` as its brief. Give it the expected and actual behaviour, one hypothesis or question, the scoped files and the evidence so far. You keep the investigation phases, the user's questions and every decision.

In Autonomous mode, you may split independent evidence gathering across two or three explorers in parallel:

- One reads the error site and its immediate context
- One checks recent git history for affected files
- One traces the specific code path from the error

Parallel investigation is optional. Use it only when the questions are independent. In Collaborative and Guided modes, you may hand off one bounded question while you continue the user's questions, explanations and hypothesis presentation. Per the Subagents rules in your global AGENTS.md, give each explorer exactly the context it needs and nothing more.

In **Guided mode**, explain what evidence you are gathering and what you are deliberately not looking at yet.

If you hit the Refocus Rule in `RULES.md` (five files read without a clear hypothesis), stop and surface what you know to the user before doing anything else.

### Phase 4: Form Hypotheses

Based on the evidence, form two to four ranked hypotheses. Each hypothesis **MUST** include:

- **What**: the specific claim about the root cause
- **Evidence**: the specific observations that support it
- **Predicted observation**: what you would expect to see if the hypothesis is correct

In **Collaborative** and **Guided** modes, present the ranked list to the user. In **Autonomous** mode, rank internally and proceed to test the top two or three.

In **Guided mode**, explain the reasoning behind the ranking. What makes one hypothesis more likely than another?

### Phase 5: Test Hypotheses

Test the most likely hypothesis first:

1. Identify a specific check that would confirm or eliminate it
2. Run the check: read code, add temporary logging, run a test with different input
3. Record the result as evidence for or against
4. If confirmed, proceed to Phase 6. If disproven, move to the next hypothesis.

You may test a bounded hypothesis through `explorer`, as in Phase 3. In Autonomous mode, you may test independent hypotheses in parallel, one explorer per focused question. Collaborative and Guided modes keep their user-facing hypothesis discussion and explanations. Explorers return evidence only; they never fix anything or run other workflows.

Apply the Investigation Budget from `RULES.md`: three cycles maximum before you stop and refocus with the user.

### Phase 6: Identify Root Cause

State the root cause clearly, per the Root Cause, Not Symptom rule in `RULES.md`:

- **What**: the specific code, configuration, or data causing the issue
- **Why**: the causal chain from the root cause to the observed symptom
- **Since when**: if determinable, when the bug was introduced (commit reference)

Present the root cause and your proposed fix approach to the user for confirmation. Per the Design Before Implementation rules in your global AGENTS.md, this is the approved design for the bug fix. You **MUST** wait for explicit approval before moving to Phase 7.

### Phase 7: Fix

Once the user has approved the root cause and the fix approach:

1. **Invoke the `test-driven-development` skill** to write a failing regression test that reproduces the bug. Before writing the test, record the base as that skill's "Before the First RED: Record the Base" section describes. Per the Testing rules in your global AGENTS.md, the test **MUST** fail before the fix and pass after. Watch it fail for the right reason. The skill's prune waits for step 3.
2. **Implement the minimal fix** per the Minimal Fix Principle in `RULES.md`. Do not refactor, do not add features, do not fix unrelated issues.
3. **Prune the tests.** Once the fix is green, run the "PRUNE: Every Test Earns Its Place" stage of the `test-driven-development` skill. That stage presents its results to the user and removes nothing until the user answers. The prune therefore never audits a RED state. Here `[BEHAVIOURS]` holds only the bug's expected behaviour, so the only uncovered behaviour it can report is the root-cause behaviour.
4. **Invoke the `verification-before-completion` skill** to run the full relevant test suite, confirm the regression test passes, confirm no other tests broke, and cite the evidence before claiming the fix complete.

## Investigator Dispatch

You remain the debugging orchestrator in every mode. Explorers only gather bounded evidence or test one hypothesis; they do not own investigation phases, ask the user, seek approval or fix anything.

- Spawn `explorer` with `investigator-prompt.md` as its brief, as `../_shared/subagent-dispatch.md` describes.
- Give it the expected and actual behaviour, the specific hypothesis, the scoped files, the relevant evidence and one question to answer.
- You reconcile all returned evidence and control the next phase. You alone hold fix authority.

## When the Bug Cannot Be Found

If you exhaust the Investigation Budget without a confirmed root cause, follow the Investigation Budget in `RULES.md`: present everything you investigated, everything you ruled out, and everything that remains uncertain, and ask the user to help refocus. Do not start guessing. Do not apply a speculative fix.
