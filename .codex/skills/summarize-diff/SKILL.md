---
name: summarize-diff
description: Use when the user asks what changed, wants a PR summary, or wants risks flagged in a diff.
---

# Summarize Diff

Summarise a code change. Use the diff or change description the user gave you. If they gave none, read the diff they mean with git, for example `git diff`, `git diff --cached` or `git diff <base>...HEAD`, and ask which range only if it is unclear.

Produce:

1. A 2-3 sentence plain-language summary of what changed and why it appears to have changed.
2. A short "Risks" line: missing error handling, behaviour changes, hardcoded values, tests that likely need updating. Write "Risks: none obvious" if clean.

Rules:

- Do not restate the diff hunk by hunk.
- Answer in the language the task is written in.
