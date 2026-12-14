# Code Style

## Comments

Write self-explanatory code: descriptive names, small single-purpose functions, explicit logic. Add a comment only when all three hold: it documents a workaround for an external bug or limitation, or a measured optimisation; you cite a ticket, issue or benchmark; and extracting a well-named function cannot express it. Refactor first. Test files carry no comments except ticket references on regression tests.

Write docblocks only when a documentation generator reads them (check for its config first), for usage examples of a published API, for annotations a framework requires, or for contracts that types cannot express, such as units or invariants.

## Functions and Names

A function is too long at more than 20 lines of logic, when it mixes abstraction levels, or when no single verb phrase names it. Only a flat, unavoidable structure (one `switch`, a config literal, straight-line integration setup) can exceed that. Use full words, single letters only in narrow scopes, and predicate names for booleans (`isActive`).

Keep each function's cognitive complexity at 15 or below: every nested branch, loop, `catch` and mixed `&&`/`||` chain raises it, so extract a named helper instead of nesting. Never nest ternary operators. Give a function at most seven parameters; group related ones into an object. A string literal used three or more times becomes a named constant.

## YAGNI

Build only what the task asks for. Add no unrequested options, flags, error handling, refactors, clean-ups, abstractions for one use, compatibility shims or speculative designs. Three similar lines beat a premature abstraction. Report an unrelated issue separately instead of fixing it in this change.

## Dependencies

Add no runtime or development dependency without the user's approval. When you propose one, state why the standard library and existing dependencies fall short, its name, version and licence, its maintenance (a release within 12 months), and its size with transitive dependencies. Prefer a small inline implementation when it would replace fewer than about 50 lines.

## Consistency

Match the existing patterns and conventions, and respect the project's formatters and linters. Do not restyle or change a pattern without the user's approval, and once approved, apply it at every site that you touch.

## Errors and Security

Fail explicitly, never silently. Use exceptions for exceptional cases and result types where failure is expected (parsing, network, file I/O). Error messages say what failed, in which operation, and how to fix it, in British English. Close the resources that you open.

Validate and sanitise input at system boundaries: request handlers, CLI arguments and environment variables, file reads and deserialisation, user-written database rows, queue consumers, third-party responses and webhooks, IPC. Use parameterised queries and context-appropriate output encoding. Never commit credentials, keys, tokens or personal data, and warn the user if a change risks it.
