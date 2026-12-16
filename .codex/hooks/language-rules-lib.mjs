import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, matchesGlob, relative, sep } from 'node:path'

export const LANGUAGES = ['go', 'javascript', 'php', 'python', 'rust', 'typescript']

const LANGUAGE_NAMES = {
  go: 'Go',
  javascript: 'JavaScript',
  php: 'PHP',
  python: 'Python',
  rust: 'Rust',
  typescript: 'TypeScript',
}

const SKIPPED_FOLDERS = new Set(['node_modules', 'vendor', 'dist', 'build', 'target'])
const PYTHON_MANIFESTS = new Set(['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile'])
const PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm
const FRONTMATTER = /^---\n([\s\S]*?)\n---\n?/
const GLOBS_LINE = /^globs:(.*)$/m

export function parseRuleFile(text) {
  const normalised = text.replaceAll('\r\n', '\n')
  const frontmatter = FRONTMATTER.exec(normalised)
  if (!frontmatter) return { globs: [], body: normalised.trim() }
  const globsLine = GLOBS_LINE.exec(frontmatter[1])
  const globs = globsLine
    ? globsLine[1].split(',').map((glob) => glob.trim()).filter((glob) => glob.length > 0)
    : []
  return { globs, body: normalised.slice(frontmatter[0].length).trim() }
}

export function loadCatalogue(rulesDir) {
  const catalogue = new Map()
  for (const language of LANGUAGES) {
    const folder = join(rulesDir, language)
    if (!existsSync(folder)) continue
    const files = readdirSync(folder).filter((name) => name.endsWith('.md')).sort()
    const rules = files.map((name) => ({ name, ...parseRuleFile(readFileSync(join(folder, name), 'utf8')) }))
    const globs = rules.flatMap((rule) => rule.globs)
    if (globs.length > 0) catalogue.set(language, { globs, rules })
  }
  return catalogue
}

function languagesOfFolder(names) {
  const found = new Set()
  const hasTsconfig = names.some((name) => name === 'tsconfig.json' || /^tsconfig\..+\.json$/.test(name))
  if (hasTsconfig) found.add('typescript')
  else if (names.includes('package.json')) found.add('javascript')
  if (names.includes('go.mod')) found.add('go')
  if (names.includes('composer.json')) found.add('php')
  if (names.includes('Cargo.toml')) found.add('rust')
  if (names.some((name) => PYTHON_MANIFESTS.has(name))) found.add('python')
  return found
}

function entriesOf(folder) {
  try {
    return readdirSync(folder, { withFileTypes: true })
  } catch {
    return []
  }
}

export function manifestLanguages(cwd) {
  const found = new Set()
  const rootEntries = entriesOf(cwd)
  const folders = [rootEntries]
  for (const entry of rootEntries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || SKIPPED_FOLDERS.has(entry.name)) continue
    folders.push(entriesOf(join(cwd, entry.name)))
  }
  for (const entries of folders) {
    const names = entries.filter((entry) => entry.isFile()).map((entry) => entry.name)
    for (const language of languagesOfFolder(names)) found.add(language)
  }
  return found
}

export function patchPaths(patch) {
  return [...String(patch).matchAll(PATCH_HEADER)].map((match) => match[1].trim())
}

function matchablePath(path, cwd) {
  const local = isAbsolute(path) ? relative(cwd, path) : path
  return local.split(sep).join('/').replace(/^(?:\.\.\/)+/, '').replace(/^\//, '')
}

export function languagesForPaths(paths, cwd, catalogue) {
  const found = new Set()
  for (const path of paths) {
    const candidate = matchablePath(path, cwd)
    for (const [language, { globs }] of catalogue) {
      if (globs.some((glob) => matchesGlob(candidate, glob))) found.add(language)
    }
  }
  return found
}

export function renderRules(languages, catalogue) {
  const sections = []
  for (const language of LANGUAGES) {
    if (!languages.has(language) || !catalogue.has(language)) continue
    const bodies = catalogue.get(language).rules.map((rule) => rule.body)
    sections.push(`# ${LANGUAGE_NAMES[language]} rules\n\n${bodies.join('\n\n')}`)
  }
  return sections.join('\n\n')
}

function stateFile(stateDir, sessionId) {
  return join(stateDir, `${String(sessionId).replaceAll(/[^\w.-]/g, '_')}.json`)
}

export function readLoaded(stateDir, sessionId) {
  try {
    return new Set(JSON.parse(readFileSync(stateFile(stateDir, sessionId), 'utf8')))
  } catch {
    return new Set()
  }
}

export function writeLoaded(stateDir, sessionId, languages) {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(stateFile(stateDir, sessionId), JSON.stringify([...languages].sort()))
}

function contextOutput(eventName, text) {
  return { hookSpecificOutput: { hookEventName: eventName, additionalContext: text } }
}

function onSessionStart(event, deps) {
  const loaded = readLoaded(deps.stateDir, event.session_id)
  const languages = new Set([...loaded, ...manifestLanguages(event.cwd)])
  writeLoaded(deps.stateDir, event.session_id, languages)
  const text = renderRules(languages, deps.catalogue)
  return text ? contextOutput('SessionStart', text) : undefined
}

function onSubagentStart(event, deps) {
  const loaded = readLoaded(deps.stateDir, event.session_id)
  const languages = new Set([...loaded, ...manifestLanguages(event.cwd)])
  const text = renderRules(languages, deps.catalogue)
  return text ? contextOutput('SubagentStart', text) : undefined
}

function onPatch(event, deps) {
  const patch = event.tool_input?.command ?? event.tool_input?.patch ?? event.tool_input?.input ?? ''
  const touched = languagesForPaths(patchPaths(patch), event.cwd, deps.catalogue)
  const loaded = readLoaded(deps.stateDir, event.session_id)
  const missing = new Set([...touched].filter((language) => !loaded.has(language)))
  if (missing.size === 0) return undefined
  writeLoaded(deps.stateDir, event.session_id, new Set([...loaded, ...missing]))
  const reason = [
    'This patch touches a language whose rules are not in your context yet. Nothing was written.',
    'Read the rules below, then send the patch again so that it follows them.',
    renderRules(missing, deps.catalogue),
  ].join('\n\n')
  return {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }
}

export function handleEvent(event, deps) {
  switch (event.hook_event_name) {
    case 'SessionStart':
      return onSessionStart(event, deps)
    case 'SubagentStart':
      return onSubagentStart(event, deps)
    case 'PreToolUse':
      return onPatch(event, deps)
    default:
      return undefined
  }
}
