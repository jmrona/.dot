# Workflow

## Design Before Implementation

Take no implementation action (production code, scaffolding, an implementation skill) until the user has explicitly approved a design. Every change needs one, and trivial changes get trivial designs. A design counts only if the user saw and approved it in the conversation, a ticket, an epic or a committed specification.

### The Brainstorming Router Is the Design Step

The `brainstorming` skill is the router. Unless the short path below applies, you **MUST** invoke it before any code edit, however obvious the change. It enters Plan and asks the user to pick standard, committee or skip mode. If the design input has `Source: work-on-ticket` and a `Mode:` line, the user already chose the mode, and the router does not ask again.

Unless the short path applies, do not bypass the router by:

- Designing in your own context and treating your message as the presented design
- Entering Plan manually instead of through the router
- Picking `brainstorming-skip` on the user's behalf (except in a ticket run, as stated above)
- Deciding that the work is too small for the router

### The Short Path for Small Changes

You can skip the router when all three criteria hold, checked against code that you read, including its callers:

1. The change is fully determined: one correct edit exists and no design decision remains.
2. The change adds no new surface: no new function, file, export, endpoint, option or dependency, and no change to what a caller observes except a corrected misspelling in user-facing text.
3. A reader can take in the change at a glance: one file and about five lines at most.

State the change in one or two sentences that name the file and the edit, then wait for explicit approval before you edit. Use no skill and no Plan mode for it.

If any criterion fails or you have doubt, use the router. Bug fixes never use the short path. TDD, verification, review and the debugging gate still apply.

### Approved Designs

- A design from any router mode that the user explicitly approved
- A design in an epic or ticket that the user wrote or approved. A ticket pickup still goes through the `brainstorming` router, which takes the mode chosen in `work-on-ticket`.
- A committed specification that the user named as the source of truth for this change
- A short path statement of the change that the user has explicitly approved

A design that the user has not answered, a vague "looks fine", or your own unconfirmed reading of the request does not count.

A bug fix's design states the failing-test reproduction and the function or module that will change.

## Sequencing

Follow the order that the design gives. Otherwise do foundations first, then features, integration and polish. Do not reorder to avoid a harder task.

## Stopping Conditions

Stop, report and wait if the design proves wrong, a subagent's blocker changes the scope, a verification failure points at the design, or you are about to bypass a rule.
