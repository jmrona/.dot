# Version Control

You can commit without asking, following these rules.

## Commits

Use Conventional Commits: `<type>(<scope>): <description> (<TICKET-KEY>)`. The scope is required, in lowercase, and names the dominant changed area. Take `<TICKET-KEY>` from the start of the branch name (`VAN3-388-fix-tabs` gives `(VAN3-388)`). If the branch has no key, omit the suffix, and do not invent one or ask. Write in British English. Add no `Co-Authored-By`, AI attribution or "Generated with" lines.

Before you write any commit message, invoke the `commit-msg` skill, which holds the full format.

## Pushes

Never run `git push` in any form. If a workflow needs a push, such as opening a pull request, stop and tell the user what comes next.

## Worktrees

If the justfile has a `worktree-create` recipe, create worktrees with `just worktree-create <branch> [--create|--pull] --path <parent>/<repo>-worktrees/<branch>`, with an absolute path. `dirname "$(git rev-parse --path-format=absolute --git-common-dir)"` prints the main checkout, which gives `<parent>` and `<repo>`. Remove them with `just worktree-drop <branch>`. Never use `git worktree add` with manual setup, because the recipe also copies environment files and installs dependencies.

## Destructive Commands

Run no destructive command without the user's explicit permission for that exact action. Permission for one is not permission for another. Destructive commands include:

- `git reset --hard` and `git reset` onto another branch
- `git checkout -- <file>` / `git restore` that discards changes
- `git clean -f` / `-fd` / `-fx`
- `git branch -D`
- `git rebase` or `git commit --amend` of pushed commits
- `git stash drop` / `git stash clear`
- `git tag -d` of pushed tags
- deleting tracked files as a version-control step

Read-only and additive commands (`git status`, `log`, `diff`, `add`, `commit`, `fetch`, `switch <existing-branch>`, `stash push`) are fine within requested work.
