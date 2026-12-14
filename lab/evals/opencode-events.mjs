// Turns the NDJSON that `opencode run --format json` prints into the shapes the
// existing scorers read: Claude-style `events` and a `timeline` of tool steps.
//
// The opencode docs do not publish the JSON event schema, so this reader does
// not depend on one envelope. It walks every object in every line and picks up
// two kinds of node, deduplicated by their `id`:
//   - a tool part:  { type: 'tool', tool, state: { status, input, output } }
//   - a usage node: any object with `tokens: { input, output, ... }`; when
//     `step-finish` parts carry tokens, only those count, so a message total
//     is not added twice
// `node lab/evals/opencode-run.mjs probe` saves the raw output, so the reader
// can be checked against the installed opencode version.

const TOOL_NAMES = {
  bash: 'Bash',
  shell: 'Bash',
  read: 'Read',
  edit: 'Edit',
  write: 'Write',
  patch: 'Edit',
  apply_patch: 'Edit',
  multiedit: 'Edit',
  grep: 'Grep',
  glob: 'Glob',
  skill: 'Skill',
  question: 'AskUserQuestion',
  task: 'Task',
  subagent: 'Task',
}

const INPUT_RENAMES = { filePath: 'file_path', path: 'file_path' }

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

function* walk(node) {
  if (Array.isArray(node)) {
    for (const item of node) yield* walk(item)
    return
  }
  if (node === null || typeof node !== 'object') return
  yield node
  for (const value of Object.values(node)) yield* walk(value)
}

function isToolPart(node) {
  return node.type === 'tool' && typeof node.tool === 'string' && node.state && typeof node.state === 'object'
}

function isUsageNode(node) {
  return node.tokens && typeof node.tokens === 'object' && typeof node.tokens.input === 'number'
}

function isTextPart(node) {
  return node.type === 'text' && typeof node.text === 'string' && !node.synthetic
}

function claudeInput(tool, input = {}) {
  const renamed = Object.fromEntries(
    Object.entries(input).map(([key, value]) => [INPUT_RENAMES[key] ?? key, value]),
  )
  if (tool === 'skill' && renamed.skill === undefined) renamed.skill = input.name ?? input.id
  if (TOOL_NAMES[tool] === 'Bash' && renamed.command === undefined) renamed.command = ''
  return renamed
}

function outputText(state) {
  const output = state.output ?? state.error ?? ''
  return typeof output === 'string' ? output : JSON.stringify(output)
}

function latestById(nodes) {
  const byId = new Map()
  let anonymous = 0
  for (const node of nodes) byId.set(node.id ?? `anonymous-${anonymous++}`, node)
  return [...byId.values()]
}

function toStep(part, index) {
  const name = TOOL_NAMES[part.tool] ?? part.tool
  return {
    timestamp: new Date(part.state.time?.start ?? index).toISOString(),
    name,
    input: claudeInput(part.tool, part.state.input),
    result: outputText(part.state),
    isError: part.state.status === 'error',
    agent: part.sessionID ?? 'parent',
  }
}

function sumUsage(nodes) {
  const total = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0, steps: 0 }
  for (const node of nodes) {
    total.input += node.tokens.input ?? 0
    total.output += node.tokens.output ?? 0
    total.reasoning += node.tokens.reasoning ?? 0
    total.cacheRead += node.tokens.cache?.read ?? 0
    total.cacheWrite += node.tokens.cache?.write ?? 0
    total.cost += typeof node.cost === 'number' ? node.cost : 0
    total.steps += 1
  }
  return total
}

// Child sessions the parent stream names, such as a `subagent` call's
// `metadata.sessionID`. Sessions started by plugins (implement_wave) are found
// by directory instead, in opencode-run.mjs.
export function namedSessionIds(lines) {
  const ids = new Set()
  for (const node of lines.flatMap((line) => [...walk(line)])) {
    if (typeof node.sessionID === 'string') ids.add(node.sessionID)
  }
  return [...ids]
}

function findSessionId(lines) {
  for (const node of lines.flatMap((line) => [...walk(line)])) {
    if (typeof node.sessionID === 'string') return node.sessionID
  }
  return undefined
}

// `opencode session export` stores a tool call as a content item of an
// assistant message: { type: 'tool', name, state: { status, input, content } },
// without `tool`, `sessionID` or a start time. Turn each one into a run-stream
// tool part so child sessions reach the timeline in time order.
function exportedToolParts(node, sessionID) {
  if (node.type !== 'assistant' || !Array.isArray(node.content)) return []
  const created = node.time?.created
  return node.content
    .filter((item) => item && item.type === 'tool' && typeof item.name === 'string' && item.state && typeof item.state === 'object')
    .map((item) => ({
      id: item.id,
      type: 'tool',
      tool: item.name,
      sessionID: node.sessionID ?? sessionID,
      state: {
        ...item.state,
        output: item.state.output ?? contentText(item.state.content),
        time: { ...item.state.time, start: item.state.time?.start ?? created },
      },
    }))
}

function contentText(content) {
  if (!Array.isArray(content)) return undefined
  return content.map((item) => (typeof item?.text === 'string' ? item.text : '')).join('\n')
}

function exportedParts(line) {
  const sessionID = line?.info?.id ?? line?.id
  return [...walk(line)].flatMap((node) => exportedToolParts(node, typeof sessionID === 'string' ? sessionID : undefined))
}

// The assistant text of exported child sessions, with the agent that wrote
// it, such as a reviewer's verdict, which the parent's tool result may not carry.
export function sessionTexts(lines) {
  return lines
    .flatMap((line) => [...walk(line)])
    .filter((node) => node.type === 'assistant' && Array.isArray(node.content))
    .flatMap((node) => node.content
      .filter((item) => item?.type === 'text' && typeof item.text === 'string' && !item.synthetic)
      .map((item) => ({ agent: String(node.agent ?? node.mode ?? ''), text: item.text })))
}

export function normaliseOpencodeRun(lines) {
  const nodes = [...lines.flatMap((line) => [...walk(line)]), ...lines.flatMap(exportedParts)]
  const steps = latestById(nodes.filter(isToolPart))
    .map(toStep)
    .map((step, index) => ({ step, index }))
    .sort((left, right) => Date.parse(left.step.timestamp) - Date.parse(right.step.timestamp) || left.index - right.index)
    .map(({ step }) => step)
  const texts = latestById(nodes.filter(isTextPart)).map((part) => part.text)
  const usageNodes = latestById(nodes.filter(isUsageNode))
  // A message total and its step parts can both carry tokens: count steps only.
  const stepUsage = usageNodes.filter((node) => node.type === 'step-finish')
  const usage = sumUsage(stepUsage.length > 0 ? stepUsage : usageNodes)
  const events = [
    {
      type: 'assistant',
      message: {
        content: [
          ...steps.map((step) => ({ type: 'tool_use', name: step.name, input: step.input })),
          ...texts.map((text) => ({ type: 'text', text })),
        ],
      },
    },
  ]
  return { events, timeline: steps, usage, sessionId: findSessionId(lines), started: lines.length > 0 }
}
