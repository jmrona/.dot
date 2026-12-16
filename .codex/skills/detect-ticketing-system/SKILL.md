---
name: detect-ticketing-system
description: Identifies the ticketing system (GitHub Issues, Jira, GitLab, Linear or none) from MCP tools, the git remote and installed CLIs.
---

# Detect Ticketing System

This skill is a reusable detection capability invoked by `create-tickets`, `work-on-ticket`, and any other skill that needs to know where tickets live for the current project. It does not create or read tickets itself; it only identifies the system.

For the rules on how tickets and epics must be structured, see `../_shared/tickets.md`. The ticket-creation and ticket-recovery skills (`create-tickets`, `work-on-ticket`) load that file when they are invoked.

## Procedure

Gather evidence in priority order and stop at the first unambiguous result: MCP tools, then git remote, then CLI availability.

### 1. Available MCP Tools

Scan the MCP tools available in this session for ticketing-system servers and tools:

| Current tool pattern | System |
|----------------------|--------|
| `mcp-atlassian` methods such as `jira_*` | Jira |
| GitHub namespace tools for issues | GitHub Issues |
| GitLab namespace tools for issues | GitLab Issues |
| Linear namespace tools for issues | Linear |

The server and tool names in this session are the evidence. If exactly one system's tools are present, record it and stop. If more than one is present, carry all candidates forward.

### 2. Git Remote

If MCP evidence did not produce exactly one result, read the origin remote URL with `git remote get-url origin`.

| Remote contains | System |
|-----------------|--------|
| `github.com` | GitHub Issues |
| `gitlab.com` | GitLab Issues |
| `dev.azure.com` | Azure DevOps |
| `bitbucket.org` | Bitbucket |

A self-hosted instance (`github.mycorp.com`, `gitlab.internal`, on-prem Jira) may still match by substring. If the substring is ambiguous, carry that ambiguity forward.

### 3. CLI Availability

If neither MCP evidence nor the git remote resolves the system, check whether `gh` or `glab` is installed, for example with `command -v gh glab`.

| Binary | System |
|--------|--------|
| `gh` | GitHub Issues |
| `glab` | GitLab Issues |

A CLI binary alone is weaker evidence than MCP tools or a matching git remote; a user may have `gh` installed without using GitHub Issues on this project. Treat CLI-only detection as a candidate, not a confirmation.

## Resolution

Resolve the evidence:

- **Exactly one system found**: return that system and the strongest mechanism that detected it (MCP > git remote > CLI).
- **More than one system found**: list the candidates and ask the user which to use before proceeding.
- **No system found**: return `none`. The caller decides its own fallback (for example, `create-tickets` writes a structured Markdown file; `work-on-ticket` asks the user to paste the ticket content directly).

This skill never writes tickets.

## Worked Example

The session has `mcp-atlassian` tools with `jira_*` methods, the origin remote is at `github.com`, and the GitHub CLI is installed.

1. MCP evidence: Jira tools are present and no other ticketing-system MCP tools are present. One system is found: Jira.
2. Remote and CLI checks are skipped because the MCP evidence already resolved the system.

Return: `{ system: "Jira", mechanism: "mcp" }`.

The git remote pointing at `github.com` does not override Jira detection. A project can live in a GitHub repository while tracking tickets in Jira; the MCP tools reflect the user's actual ticketing workflow, so they win.
