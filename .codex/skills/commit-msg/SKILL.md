---
name: commit-msg
description: Use before writing any commit message, including commits inside other work. Works from the staged diff or a change description and the ticket key in the branch name, if any.
---

# Commit Message

Generate ONE conventional commit message for the change. Read the staged diff (`git diff --cached`) or the change description you were given, and take the ticket key from the start of the branch name (`git branch --show-current`).

Format:

- First line: `type(scope): summary (TICKET-KEY)`, at most 72 characters including the suffix. Types: feat, fix, refactor, docs, test, chore, perf, build, ci, style, revert.
- Optional body: only if the change is non-obvious; 1-3 lines explaining the why, wrapped at 72 chars.

Rules:

- When you return the message rather than commit it, output only the message, with no code fences and no commentary.
- Add no `Co-Authored-By`, AI attribution or "Generated with" lines.
- If the task contains multiple unrelated changes, pick the dominant one for the subject and mention the rest in the body.
- Use the ticket key from the branch name. If the branch has none, omit the suffix and never guess one.
- English, regardless of the task language, unless the task explicitly asks otherwise.

## Full Commit Message Format

Subject line:

- Use the imperative mood (`add`, not `added` or `adds`).
- Lowercase after the type (`feat(ui): add colour picker (EMBER-12)`, not `feat(ui): Add colour picker (EMBER-12)`).
- No trailing full stop.

Body (optional):

- Explain *why*, not *what* (the diff shows the what).
- Reference tickets or issues where relevant.
