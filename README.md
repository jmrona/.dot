# .dot

This repository collects my dot directories, such as `.opencode` and `.claude`. I will add more over time.

## Index

- [.opencode](.opencode/): the opencode v2 harness of agents, commands, plugins, rules and skills.
- [.claude](.claude/): the Claude Code harness of rules, skills, hooks and statusline.
- [.codex](.codex/): the Codex harness for the CLI and the desktop app. See [Codex](#codex).
- [Claude Code mods](#claude-code-mods): the function-hook plugins that guard and monitor Claude Code sessions.

## Claude Code statusline

The script `.claude/statusline-command.sh` shows the current directory and the git branch with a clean or dirty marker. It also shows the model, and the usage of the 5-hour and 7-day rate limits with their reset times.

The script needs `jq` and a terminal with truecolor support. It honours `NO_COLOR`. The `statusLine` entry in `.claude/settings.json` wires it in with `bash ~/.claude/statusline-command.sh`.

### Install a Nerd Font

The statusline uses Nerd Font glyphs. Without a Nerd Font, they show as empty boxes or question marks. Any Nerd Font works, and JetBrainsMono is only a suggestion.

On macOS, install the font with Homebrew:

```bash
brew install --cask font-jetbrains-mono-nerd-font
```

On Linux, download JetBrainsMono from https://www.nerdfonts.com/font-downloads. Then unzip it into `~/.local/share/fonts` and rebuild the font cache:

```bash
mkdir -p ~/.local/share/fonts
unzip ~/Downloads/JetBrainsMono.zip -d ~/.local/share/fonts
fc-cache -fv
```

Select "JetBrainsMono Nerd Font" as the font in the terminal settings. Then restart the terminal.

## Claude Code mods

Mods are Claude Code function-hook plugins. They live in `.claude/mods/<mod>/`, and each one has its own README. Mods work with Claude Code only, because opencode has no counterpart.

| Mod | What it does | Scope |
| --- | --- | --- |
| `git-guard` | Stops the model and its subagents from pushing, adding `Co-Authored-By` trailers, running destructive git commands, writing commit messages outside the format and committing secret files. | Any repository |
| `waves` | Shows the subagents that the main loop spawns, grouped in waves, in a pane beside the chat. | Any repository |
| `ember-guard` | Blocks commands that switch the shared Docker stack, edits to generated code and `php artisan test`. | Ember only |
| `ember-evals-budget` | Allows one full `just api evals` run, then asks for `/allow-evals` before another. | Ember only |
| `ember-stack` | Shows a band above the prompt when the shared Docker stack mounts another worktree. | Ember only |
| `ember-verification` | Shows which Ember pillars have fresh `check` and `test` runs since their last edit. | Ember only |

### General mods (any repository)

The mods `git-guard` and `waves` work in any repository. Follow these steps:

1. Copy them to `~/.claude/mods/`. Run this command from the `.dot` root:

   ```bash
   for mod in git-guard waves; do
     rsync -a --delete --exclude .claude-plugin/types --exclude tsconfig.json ".claude/mods/$mod/" ~/.claude/mods/"$mod"/
   done
   ```

2. Add their two folders to `env.CLAUDE_CODE_PLUGIN_DIRS` in `~/.claude/settings.json`. Separate the paths with `:`:

   ```json
   {
     "env": {
       "CLAUDE_CODE_PLUGIN_DIRS": "~/.claude/mods/git-guard:~/.claude/mods/waves"
     }
   }
   ```

   Claude Code reads this variable from the process environment or the user settings, never from a project's settings.

3. Start a new Claude Code session. Sessions that were already open do not load new mods.

To check the mods, ask the model to run `git push`. The call is refused with "Pushes are forbidden". Then type `/waves`, and the pane answers "Waves pane opened.".

### Promote the harness

Instead of the manual steps, you can promote the harness with `lab/promote.mjs`. Run these commands from the `.dot` root:

```bash
node lab/promote.mjs
node lab/promote.mjs --apply
node lab/promote.mjs --restore <stamp>
```

- `node lab/promote.mjs` runs the preflight checks and prints a preview. It writes nothing. The preflight fails if `.claude`, `.opencode` or `.codex` has uncommitted changes, or if `node lab/integrity.mjs` or `node lab/surface.mjs check` fails.
- `node lab/promote.mjs --apply` backs up the managed paths, copies the harness and runs two canaries. If the copy or a canary fails, it restores the backup.
- `node lab/promote.mjs --restore <stamp>` restores the backup with that stamp. If the stamp does not exist, the error lists the available stamps.

The command manages the rules, hooks, skills, mods, `statusline-command.sh`, `.mcp.json` and `settings.json` of `~/.claude`. It also manages the rules, agents, commands, scripts, tests, skills, plugins, `AGENTS.md`, `package.json`, `opencode.json` and `cli.json` of `~/.config/opencode`, and the `AGENTS.md`, agents, rules, hooks, language rules, `hooks.json` and `config.toml` of `~/.codex` (or `$CODEX_HOME`), plus the Codex skills in `~/.agents/skills`, where it leaves skills it does not manage alone. Add `--only codex` to promote one target.

Backups go to `~/.harness-backups/<stamp>/`, where the stamp is the local time as `YYYYMMDD-HHMMSS`.

Skills, mods or plugins that exist only in the live folder are listed in the preview as "solo en destino" but never deleted. The JSON files are merged, so local-only keys such as `autoMode` stay. If a scalar differs, the repository value wins and the preview lists the conflict.

### Ember mods (Ember checkouts and worktrees only)

The mods `ember-guard`, `ember-evals-budget`, `ember-stack` and `ember-verification` work only in an Ember checkout or worktree. Follow these steps:

1. Copy them to `~/.claude/mods/`. Run this command from the `.dot` root:

   ```bash
   for mod in ember-guard ember-evals-budget ember-stack ember-verification; do
     rsync -a --delete --exclude .claude-plugin/types --exclude tsconfig.json ".claude/mods/$mod/" ~/.claude/mods/"$mod"/
   done
   ```

2. Add their four folders to `env.CLAUDE_CODE_PLUGIN_DIRS` as well. The variable then holds all six mod paths:

   ```json
   {
     "env": {
       "CLAUDE_CODE_PLUGIN_DIRS": "~/.claude/mods/git-guard:~/.claude/mods/waves:~/.claude/mods/ember-guard:~/.claude/mods/ember-evals-budget:~/.claude/mods/ember-stack:~/.claude/mods/ember-verification"
     }
   }
   ```

3. Set `emberRemote` for each of the four mods. Write the host and path of the Ember git remote, without a scheme. Set it only under `pluginConfigs.<mod>.options.emberRemote` in `~/.claude/settings.json`. The mod matches HTTPS and SSH remotes alike.

   ```json
   {
     "pluginConfigs": {
       "ember-guard": {
         "options": { "emberRemote": "gitlab.example.com/acme/app" }
       },
       "ember-evals-budget": {
         "options": { "emberRemote": "gitlab.example.com/acme/app" }
       },
       "ember-stack": {
         "options": { "emberRemote": "gitlab.example.com/acme/app" }
       },
       "ember-verification": {
         "options": { "emberRemote": "gitlab.example.com/acme/app" }
       }
     }
   }
   ```

   Never write the real value in this repository, because it is public. An Ember mod does nothing while `emberRemote` is unset or empty.

4. In each new worktree, run `mise trust` once. The `ember-stack` mod runs `just docker which`, and mise refuses an untrusted `mise.toml`.

5. Start a new Claude Code session inside the Ember checkout or a worktree.

To check the mods, ask the model to run `just docker up`. The call is refused. Then type `/verification`, and the pane answers "Verification pane opened.". If the stack mounts another worktree, a band appears above the prompt. If nothing happens, run `git remote get-url origin` and check that its output ends with the `emberRemote` value.

### Develop and test

Run these commands from the `.dot` repository root, because the paths are relative:

- `claude plugin test .claude/mods/<mod>` runs the tests of a mod.
- `claude plugin validate .claude/mods/<mod>` checks that a mod is well formed.
- `claude --plugin-dir .claude/mods/<mod>` starts a session with one mod loaded.

### Turn a mod off

Remove its path from `CLAUDE_CODE_PLUGIN_DIRS` in `~/.claude/settings.json`.

## Codex

`.codex/` holds the Codex harness. `node lab/promote.mjs --only codex --apply` installs it into `~/.codex`:

- `AGENTS.md`: the global working agreements, condensed from `.opencode/rules/common`. Codex does not truncate the global file; the 32 KiB limit applies only to project files. `node lab/context-budget.mjs` checks it against `codexAlwaysOn`.
- `agents/`: the `planner` and `final_reviewer` subagents on `gpt-6.3-astra`, and the `reviewer` on `gpt-6.2-sol`. `/review` uses `review_model`.
- `rules/default.rules`: an exec policy that forbids `git push`.
- `hooks.json` and `hooks/`: `language-rules.mjs` injects the rules of `.opencode/rules/<language>` when a session starts in a project of that language, or before the first patch to such a file. Codex has no `globs` for Markdown instructions, so the hook reads them instead. `git-guard.mjs` reuses the Claude git guard for every shell command.
- `config.toml`: only the managed keys. The promotion merges them into the live file and keeps every other key, such as plugins and the desktop settings.
- `skills/`: the discipline, review and ticket skills, adapted from `.opencode/skills`. They install into `~/.agents/skills`, the folder Codex reads for user skills, next to any skill of your own there: commit-msg, create-tickets, debugging, design-review, detect-ticketing-system, pick-up-jira-work, receiving-code-review, requesting-code-review, summarize-diff, test-driven-development, verification-before-completion and work-on-ticket. `skills/_shared/subagent-dispatch.md` maps each delegation to the `reviewer`, `final_reviewer`, `planner`, `explorer` or `worker` agent. requesting-code-review, test-driven-development and verification-before-completion run only when you ask for them with `$name`: their rule is already in `AGENTS.md`, and running on their own they doubled the eval cost with no gain in pass rate. The orchestration skills (subagent-driven-development, fast-path-implementation, dispatching-parallel-agents and brainstorming) are not ported: Codex plans in Plan mode and decides how to delegate. opencode also reads `~/.agents/skills`, but its own skills of the same name take precedence.

After the first promotion, open `/hooks` in Codex and trust the two hooks. Codex runs no hook it has not trusted.

Run the hook and skill tests with `node --test .codex/tests/*.test.mjs`. After a promotion, restart Codex and check the list in `/skills`.

### Codex evals

`lab/evals/codex-run.mjs` runs the portable eval scenarios with `codex exec --json`. Each run installs the harness into a fresh home under `lab/baselines/codex-homes/`: `CODEX_HOME` is its `.codex` and `HOME` points at it, so Codex reads the harness skills from its `.agents/skills` and none of yours. It never uses the login in `~/.codex`. It authenticates with the API key in `CODEX_API_KEY` when it is set. Otherwise it uses a ChatGPT login kept only for the evals, created once with `node lab/evals/codex-run.mjs login` in `lab/baselines/codex-auth/`. That login runs one session at a time and counts against your plan's limits.

```sh
read -s CODEX_API_KEY && export CODEX_API_KEY
node lab/evals/codex-run.mjs probe
node lab/evals/codex-run.mjs capture --label base --runs 3
node lab/evals/codex-run.mjs compare --baseline opencode:base --candidate base
unset CODEX_API_KEY
```

`probe` makes one cheap call and saves the raw output to `lab/baselines/codex-probe/`. `capture` writes `lab/baselines/codex-<label>.json`. `compare` reads `opencode:<label>` from an opencode capture.

## Notes

The file `.opencode/opencode.json` holds absolute paths that are specific to my machine. The files in `.claude/hooks/` and `.claude/.mcp.json` also hold absolute paths that are specific to my machine. Adapt them to your own machine before you use them.
