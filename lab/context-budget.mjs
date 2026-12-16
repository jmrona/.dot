import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const CHARACTERS_PER_TOKEN = 4
const INSTALLED_PREFIX = /^.*\/\.config\/opencode\//

export function estimateTokens(text) {
  return Math.ceil(text.length / CHARACTERS_PER_TOKEN)
}

function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---/.exec(text)
  return match ? match[1] : ''
}

function listedFields(text) {
  return frontmatter(text).split('\n').filter((line) => /^(name|description):/.test(line)).join('\n')
}

function read(file) {
  return fs.readFileSync(file, 'utf8')
}

function listFiles(directory, pattern) {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory).filter((name) => pattern.test(name)).sort().map((name) => path.join(directory, name))
}

function instructionFiles(harnessDir) {
  const config = JSON.parse(read(path.join(harnessDir, 'opencode.json')))
  return (config.instructions ?? []).map((entry) => path.join(harnessDir, entry.replace(INSTALLED_PREFIX, '')))
}

function skillFiles(harnessDir) {
  const skillsDir = path.join(harnessDir, 'skills')
  return fs.readdirSync(skillsDir)
    .map((name) => path.join(skillsDir, name, 'SKILL.md'))
    .filter((file) => fs.existsSync(file))
    .sort()
}

function entry(harnessDir, file, text) {
  return { file: path.relative(harnessDir, file), tokens: estimateTokens(text) }
}

function sum(entries) {
  return entries.reduce((total, item) => total + item.tokens, 0)
}

export function measureHarness(harnessDir) {
  const instructions = instructionFiles(harnessDir).map((file) => entry(harnessDir, file, read(file)))
  const agentsFile = path.join(harnessDir, 'AGENTS.md')
  const agentsMd = fs.existsSync(agentsFile) ? [entry(harnessDir, agentsFile, read(agentsFile))] : []
  const skills = skillFiles(harnessDir)
  const skillDescriptions = skills.map((file) => entry(harnessDir, file, listedFields(read(file))))
  const agentDescriptions = listFiles(path.join(harnessDir, 'agents'), /\.md$/).map((file) => entry(harnessDir, file, listedFields(read(file))))
  const alwaysOn = { instructions, agentsMd, skillDescriptions, agentDescriptions }
  const languages = fs.readdirSync(path.join(harnessDir, 'rules')).filter((name) => name !== 'common').sort()
  const languageRules = languages.map((language) => ({
    file: `rules/${language}`,
    tokens: sum(listFiles(path.join(harnessDir, 'rules', language), /\.md$/).map((file) => entry(harnessDir, file, read(file)))),
  }))
  const skillBodies = skills.map((file) => entry(harnessDir, file, read(file))).sort((left, right) => right.tokens - left.tokens)
  return {
    alwaysOn,
    alwaysOnTotal: Object.values(alwaysOn).reduce((total, items) => total + sum(items), 0),
    onDemand: { languageRules, skillBodies },
  }
}

function tomlDescription(text) {
  const match = /^description\s*=\s*"(.*)"$/m.exec(text)
  return match ? match[1] : ''
}

export function measureCodex(codexDir) {
  const agentsFile = path.join(codexDir, 'AGENTS.md')
  if (!fs.existsSync(agentsFile)) return undefined
  const agentsMd = entry(codexDir, agentsFile, read(agentsFile))
  const agentDescriptions = listFiles(path.join(codexDir, 'agents'), /\.toml$/).map((file) => entry(codexDir, file, tomlDescription(read(file))))
  // config.toml sets omit_skill_descriptions = false, so Codex lists each
  // skill's name and description in every session.
  const skillDescriptions = fs.existsSync(path.join(codexDir, 'skills'))
    ? skillFiles(codexDir).map((file) => entry(codexDir, file, listedFields(read(file))))
    : []
  return { agentsMd, agentDescriptions, skillDescriptions, total: agentsMd.tokens + sum(agentDescriptions) + sum(skillDescriptions) }
}

export function codexBudgetProblems(codexReport, budget) {
  if (codexReport === undefined || budget.codexAlwaysOn === undefined) return []
  if (codexReport.total <= budget.codexAlwaysOn) return []
  return [`The Codex always-on context is ~${codexReport.total} tokens, over the budget of ${budget.codexAlwaysOn}.`]
}

export function formatReport(report, { top = 10 } = {}) {
  const lines = [`Always-on harness context: ~${report.alwaysOnTotal} tokens (estimate: characters / ${CHARACTERS_PER_TOKEN})`]
  for (const [group, items] of Object.entries(report.alwaysOn)) {
    lines.push(`  ${group}: ~${sum(items)}`)
    for (const item of [...items].sort((left, right) => right.tokens - left.tokens).slice(0, top)) lines.push(`    ${String(item.tokens).padStart(6)}  ${item.file}`)
  }
  lines.push('On demand, per language when its files appear:')
  for (const item of report.onDemand.languageRules) lines.push(`    ${String(item.tokens).padStart(6)}  ${item.file}`)
  lines.push(`On demand, when a skill loads (largest ${top}):`)
  for (const item of report.onDemand.skillBodies.slice(0, top)) lines.push(`    ${String(item.tokens).padStart(6)}  ${item.file}`)
  lines.push('Not counted: the opencode system prompt, tool schemas and MCP tools, which the harness does not write.')
  return lines.join('\n')
}

export function budgetProblems(report, budget) {
  const problems = []
  if (report.alwaysOnTotal > budget.alwaysOn) {
    problems.push(`The always-on context is ~${report.alwaysOnTotal} tokens, over the budget of ${budget.alwaysOn}.`)
  }
  for (const item of report.onDemand.skillBodies) {
    if (item.tokens > budget.skillBody) problems.push(`${item.file} is ~${item.tokens} tokens, over the skill budget of ${budget.skillBody}.`)
  }
  for (const item of report.onDemand.languageRules) {
    if (item.tokens > budget.languageRules) problems.push(`${item.file} is ~${item.tokens} tokens, over the language budget of ${budget.languageRules}.`)
  }
  return problems
}

export function parseArgs(args) {
  const options = { harnessDir: undefined, max: undefined, json: false, budgetFile: undefined }
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === '--json') options.json = true
    else if (argument === '--max') options.max = Number(args[++index])
    else if (argument === '--harness') options.harnessDir = args[++index]
    else if (argument === '--check') options.budgetFile = args[++index]
    else return null
  }
  if (options.max !== undefined && !Number.isFinite(options.max)) return null
  return options
}

export function runCli(args, { repoDir, log = console.log, error = console.error }) {
  const options = parseArgs(args)
  if (!options) {
    error('Usage: node lab/context-budget.mjs [--harness <dir>] [--max <tokens>] [--check <budget.json>] [--json]')
    return 2
  }
  const report = measureHarness(options.harnessDir ?? path.join(repoDir, '.opencode'))
  log(options.json ? JSON.stringify(report, null, 2) : formatReport(report))
  if (options.max !== undefined && report.alwaysOnTotal > options.max) {
    error(`The always-on context is ~${report.alwaysOnTotal} tokens, over the budget of ${options.max}.`)
    return 1
  }
  const codexReport = options.harnessDir === undefined ? measureCodex(path.join(repoDir, '.codex')) : undefined
  if (codexReport !== undefined && !options.json) log(`Codex always-on context (AGENTS.md, agent and skill descriptions): ~${codexReport.total} tokens`)
  if (options.budgetFile !== undefined) {
    const budget = JSON.parse(fs.readFileSync(options.budgetFile, 'utf8'))
    const problems = [...budgetProblems(report, budget), ...codexBudgetProblems(codexReport, budget)]
    if (problems.length > 0) {
      error([...problems, 'Compress the file, or raise the budget in the same commit and say why.'].join('\n'))
      return 1
    }
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runCli(process.argv.slice(2), { repoDir: path.resolve(import.meta.dirname, '..') })
}
