# Testing

## What Makes a Good Test

- Name the scenario and expected behaviour in a full phrase, so a failure explains itself.
- Test one behaviour. If the name needs "and", split the test.
- Exercise real code. Mock only true system boundaries: network, filesystem beyond a temporary directory, clocks, randomness. Never mock the code under test, pure functions, data classes or collaborators that you own.
- Show how the code is used, not how it is implemented.
- A flaky test is broken and must be fixed, unless the Meaningful Assertions section below allows its removal.

## Meaningful Assertions

A test exists to catch a genuine regression in the behaviour it names. If you cannot name the defect an assertion would catch, narrow or drop it. Assert the promised behaviour, not incidental structure: no counts or full-object and snapshot equality unless the behaviour is about them. A test must not fail because unrelated code changed.

A test earns its place only when it catches a defect that no other test catches. Remove a test only when another test fails on the same defect or when it can fail on no defect. Never remove the last test that can catch a defect in a behaviour.

## Test-Driven Development

**No production code without a failing test first.** Write the test, run it and watch it fail for the expected reason. An error (syntax, import, missing symbol) is not RED, and a test that passes at once tests nothing new. Then write the minimal code to pass, run it, and confirm that nothing else broke and the output is clean. If you wrote production code before its test, delete it and start from a failing test.

TDD applies to features, bug fixes, behaviour-changing refactors, scripts and hooks. Every bug fix starts with a failing test that reproduces the bug. In GREEN, add nothing that the test does not need (see `coding-style.md`).

For instruction files (rules, skills, prompts, documentation) and non-executable configuration, write a check first instead, such as a grep that fails before the edit and passes after. Run it and cite the output. This is a standing approval. Throwaway prototypes and generated code skip TDD only with the user's explicit approval.

`../../skills/test-driven-development/RULES.md` holds the procedural rules that load with the skill.
