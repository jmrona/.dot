// Turns the JSONL that `codex exec --json` prints, plus the session rollouts
// that Codex writes under $CODEX_HOME/sessions, into the shapes the existing
// scorers read: Claude-style `events` and a `timeline` of tool steps.
//
// The exec event types follow codex-rs/exec/src/exec_events.rs:
//   item.completed with item.type command_execution, file_change, mcp_tool_call,
//   collab_tool_call or agent_message; turn.completed with usage.
// Codex counts cached and cache-write tokens inside input_tokens, and reasoning
// tokens inside output_tokens. The usage here splits them, as the opencode
// reader does: input is the uncached part, output excludes reasoning.
// `node lab/evals/codex-run.mjs probe` saves the raw output, so the reader can
// be checked against the installed Codex version.

export function parseJsonLines(output) {
  return String(output)
    .split('\n')
    .flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
}

const EDIT_KINDS = { add: 'Write', delete: 'Edit', update: 'Edit' }

// Codex reports a command as the shell call that ran it, quoted, for example
// `/bin/zsh -lc 'npm test'`. The scorers read the program that the model asked
// for, as Claude and opencode report it, so the wrapper comes off here.
const SHELL_WRAPPER = /^["']?(?:\S*\/)?(?:ba|z|da)?sh["']?\s+-l?c\s+([\s\S]+)$/

function unquoteShellWord(text) {
  let word = ''
  let index = 0
  while (index < text.length) {
    const character = text[index]
    if (character === "'") {
      const end = text.indexOf("'", index + 1)
      if (end === -1) return undefined
      word += text.slice(index + 1, end)
      index = end + 1
    } else if (character === '"') {
      index += 1
      while (index < text.length && text[index] !== '"') {
        if (text[index] === '\\' && '"\\$`\n'.includes(text[index + 1])) index += 1
        word += text[index]
        index += 1
      }
      if (index >= text.length) return undefined
      index += 1
    } else if (/\s/.test(character)) {
      return undefined
    } else {
      if (character === '\\') index += 1
      word += text[index] ?? ''
      index += 1
    }
  }
  return word
}

export function unwrapShellCommand(command) {
  const match = SHELL_WRAPPER.exec(String(command).trim())
  if (!match) return command
  return unquoteShellWord(match[1].trim()) ?? command
}

function stepsOfItem(item, index) {
  const base = { timestamp: new Date(index).toISOString(), agent: 'parent' }
  switch (item.type) {
    case 'command_execution':
      return [{ ...base, name: 'Bash', input: { command: unwrapShellCommand(item.command ?? '') }, result: item.aggregated_output ?? '', isError: item.exit_code !== 0 }]
    case 'file_change':
      return (item.changes ?? []).map((change) => ({
        ...base,
        name: EDIT_KINDS[change.kind] ?? 'Edit',
        input: { file_path: change.path },
        result: item.status ?? '',
        isError: item.status === 'failed',
      }))
    case 'mcp_tool_call':
      return [{ ...base, name: `mcp__${item.server}__${item.tool}`, input: item.arguments ?? {}, result: JSON.stringify(item.result ?? item.error ?? ''), isError: Boolean(item.error) }]
    case 'collab_tool_call':
      if (item.tool !== 'spawn_agent') return []
      return [{ ...base, name: 'Task', input: { prompt: item.prompt ?? '', agents: item.receiver_thread_ids ?? [] }, result: '', isError: item.status === 'failed' }]
    default:
      return []
  }
}

function completedItems(lines) {
  const byId = new Map()
  let anonymous = 0
  for (const line of lines) {
    if (line?.type !== 'item.completed' || !line.item) continue
    byId.set(line.item.id ?? `anonymous-${anonymous++}`, line.item)
  }
  return [...byId.values()]
}

export function emptyUsage() {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, steps: 0 }
}

export function addCodexUsage(total, usage) {
  const cached = usage.cached_input_tokens ?? 0
  const written = usage.cache_write_input_tokens ?? 0
  const reasoning = usage.reasoning_output_tokens ?? 0
  total.input += Math.max(0, (usage.input_tokens ?? 0) - cached - written)
  total.cacheRead += cached
  total.cacheWrite += written
  total.output += Math.max(0, (usage.output_tokens ?? 0) - reasoning)
  total.reasoning += reasoning
  return total
}

function streamUsage(lines) {
  const total = emptyUsage()
  for (const line of lines) {
    if (line?.type !== 'turn.completed' || !line.usage) continue
    addCodexUsage(total, line.usage)
    total.steps += 1
  }
  return total
}

// Each rollout is one thread: the root session or a subagent. Its last
// token_count event carries the running total of that thread.
export function rolloutUsage(rolloutTexts) {
  const total = emptyUsage()
  let threads = 0
  for (const text of rolloutTexts) {
    const counts = parseJsonLines(text).filter((line) => line?.payload?.type === 'token_count' && line.payload.info?.total_token_usage)
    if (counts.length === 0) continue
    addCodexUsage(total, counts.at(-1).payload.info.total_token_usage)
    total.steps += counts.length
    threads += 1
  }
  return { usage: total, threads }
}

export function threadIdOf(lines) {
  return lines.find((line) => line?.type === 'thread.started')?.thread_id
}

export function normaliseCodexRun(lines, rolloutTexts = []) {
  const items = completedItems(lines)
  const timeline = items.flatMap(stepsOfItem)
  const texts = items.filter((item) => item.type === 'agent_message').map((item) => item.text ?? '')
  const fromRollouts = rolloutUsage(rolloutTexts)
  const usage = fromRollouts.threads > 0 ? fromRollouts.usage : streamUsage(lines)
  usage.childSessions = Math.max(0, fromRollouts.threads - 1)
  const events = [
    {
      type: 'assistant',
      message: {
        content: [
          ...timeline.map((step) => ({ type: 'tool_use', name: step.name, input: step.input })),
          ...texts.map((text) => ({ type: 'text', text })),
        ],
      },
    },
  ]
  return { events, timeline, usage, sessionId: threadIdOf(lines), started: lines.length > 0 }
}
