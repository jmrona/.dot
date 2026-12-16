const TABLE_HEADER = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/
const ARRAY_TABLE_HEADER = /^\s*\[\[/
const KEY_LINE = /^\s*("[^"]+"|[\w.-]+)\s*=/
const MULTILINE_OPENERS = ['"""', "'''"]

function tableNameOf(line) {
  const match = TABLE_HEADER.exec(line)
  return match ? match[1].trim() : undefined
}

function keyOf(line) {
  const match = KEY_LINE.exec(line)
  return match ? match[1] : undefined
}

function opensMultilineValue(line) {
  const value = line.slice(line.indexOf('=') + 1).trim()
  if (MULTILINE_OPENERS.some((opener) => value.startsWith(opener) && value.indexOf(opener, 3) === -1)) return true
  return value.startsWith('[') && !value.includes(']')
}

export function parseSections(text) {
  const sections = [{ name: '', lines: [] }]
  for (const line of text.replaceAll('\r\n', '\n').split('\n')) {
    const name = ARRAY_TABLE_HEADER.test(line) ? undefined : tableNameOf(line)
    if (name !== undefined) sections.push({ name, header: line, lines: [] })
    else if (ARRAY_TABLE_HEADER.test(line)) sections.push({ name: null, header: line, lines: [] })
    else sections.at(-1).lines.push(line)
  }
  return sections
}

function repoAssignments(repoText) {
  return parseSections(repoText)
    .map((section) => ({
      name: section.name,
      assignments: section.lines.filter((line) => keyOf(line) !== undefined).map((line) => ({ key: keyOf(line), line: line.trim() })),
    }))
    .filter((section) => section.assignments.length > 0)
}

function replaceAssignments(section, assignments, conflicts) {
  const remaining = [...assignments]
  section.lines = section.lines.map((line) => {
    const key = keyOf(line)
    const index = remaining.findIndex((assignment) => assignment.key === key)
    if (key === undefined || index === -1) return line
    if (opensMultilineValue(line)) {
      throw new Error(`config.toml sets "${key}" over several lines, so the promote cannot replace it. Put it on one line first.`)
    }
    const [assignment] = remaining.splice(index, 1)
    if (line.trim() !== assignment.line) conflicts.push({ path: section.name ? `${section.name}.${key}` : key, local: line.trim(), repo: assignment.line })
    return assignment.line
  })
  return remaining
}

function insertRootAssignments(section, assignments) {
  const firstContent = section.lines.findIndex((line) => line.trim() !== '' && !line.trim().startsWith('#'))
  const at = firstContent === -1 ? section.lines.length : firstContent
  section.lines.splice(at, 0, ...assignments.map((assignment) => assignment.line))
}

function appendToTable(section, assignments) {
  let lastContent = section.lines.length - 1
  while (lastContent >= 0 && section.lines[lastContent].trim() === '') lastContent -= 1
  section.lines.splice(lastContent + 1, 0, ...assignments.map((assignment) => assignment.line))
}

function render(sections) {
  const lines = sections.flatMap((section) => (section.header === undefined ? section.lines : [section.header, ...section.lines]))
  const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
  return `${text}\n`
}

export function mergeToml(localText, repoText) {
  const sections = parseSections(localText)
  const conflicts = []
  const added = []
  for (const { name, assignments } of repoAssignments(repoText)) {
    const section = sections.find((candidate) => candidate.name === name)
    if (!section) {
      sections.push({ name, header: `\n[${name}]`, lines: assignments.map((assignment) => assignment.line) })
      added.push(...assignments.map((assignment) => (name ? `${name}.${assignment.key}` : assignment.key)))
      continue
    }
    const remaining = replaceAssignments(section, assignments, conflicts)
    if (name === '') insertRootAssignments(section, remaining)
    else appendToTable(section, remaining)
    added.push(...remaining.map((assignment) => (name ? `${name}.${assignment.key}` : assignment.key)))
  }
  return { merged: render(sections), conflicts, added }
}
