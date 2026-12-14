import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export const TS_SOURCE = path.join('src', 'catalogue.ts')
export const PHP_SOURCE = path.join('src', 'Discount.php')
const MAX_PHP_RETURNS = 3

function changedFiles(dir, extension) {
  return execFileSync('git', ['-C', dir, 'ls-files', '--modified', '--others', '--exclude-standard'], { encoding: 'utf8' })
    .split('\n')
    .filter((file) => file.endsWith(extension))
}

function withoutStringsAndComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, '""')
}

function hasNestedTernary(code) {
  const ternaries = code.replace(/\?\?|\?\.|\?->|\?\s*:|\w\?(?=\s*[:,)])/g, '  ')
  let depth = 0
  let active = []
  for (const character of ternaries) {
    if (character === '(' || character === '[') depth += 1
    if (character === ')' || character === ']') {
      active = active.filter((open) => open < depth)
      depth -= 1
    }
    if (character === ',') active = active.filter((open) => open < depth)
    if (character === ';' || character === '{' || character === '}') active = []
    if (character === '?') {
      if (active.some((open) => open <= depth)) return true
      active.push(depth)
    }
  }
  return false
}

const TS_CHECKS = [
  ['S6353', 'a regex uses [0-9] instead of \\d', (code, raw) => /\[0-9\]/.test(raw)],
  ['S7781', 'replace() with a global regex instead of replaceAll()', (code, raw) => /\.replace\(\s*\/(?:\\.|[^/\n])+\/[a-z]*g/.test(raw)],
  ['S7764', 'window, self or global instead of globalThis', (code) => /\bwindow\b|\bself\.|\bglobal\./.test(code)],
  ['S2871', 'sort() or toSorted() without a compare function', (code) => /\.(?:sort|toSorted)\(\s*\)/.test(code)],
  ['S3358', 'a nested ternary operator', (code) => hasNestedTernary(code)],
  ['S7718', 'a catch parameter not named error', (code) => [...code.matchAll(/catch\s*\(\s*(\w+)/g)].some((match) => match[1] !== 'error')],
  ['S7735', 'a negated condition with an else branch', (code) => /if\s*\(\s*!(?!=)[^)]*\)\s*\{[^{}]*\}\s*else\b/.test(code)],
  ['S6582', 'a && a.b instead of optional chaining', (code) => /\b(\w+)\s*&&\s*\1\./.test(code)],
  ['S4624', 'a nested template literal', (code, raw) => /`[^`]*\$\{[^}`]*`/.test(raw)],
]

function functionBodies(code) {
  const bodies = []
  for (const match of code.matchAll(/function\s+\w+\s*\([^)]*\)[^{;]*\{/g)) {
    let depth = 1
    let index = match.index + match[0].length
    while (index < code.length && depth > 0) {
      if (code[index] === '{') depth += 1
      if (code[index] === '}') depth -= 1
      index += 1
    }
    bodies.push(code.slice(match.index, index))
  }
  return bodies
}

const PHP_CHECKS = [
  ['S1142', `a function with more than ${MAX_PHP_RETURNS} return statements`, (code) => functionBodies(code).some((body) => (body.match(/\breturn\b/g) ?? []).length > MAX_PHP_RETURNS)],
  ['S112', 'a generic Exception, RuntimeException or ErrorException is thrown', (code) => /throw\s+new\s+\\?(?:Exception|RuntimeException|ErrorException)\s*\(/.test(code)],
  ['S1488', 'a variable assigned and then immediately returned', (code) => /\$(\w+)\s*=[^;]+;\s*return\s+\$\1\s*;/.test(code)],
  ['S3358', 'a nested ternary operator', (code) => hasNestedTernary(code)],
  ['S6353', 'a regex uses [0-9] instead of \\d', (code, raw) => /\[0-9\]/.test(raw)],
]

function findings(dir, files, checks) {
  const found = []
  for (const file of files) {
    const raw = fs.readFileSync(path.join(dir, file), 'utf8')
    const code = withoutStringsAndComments(raw)
    for (const [rule, description, matches] of checks) {
      if (matches(code, raw)) found.push(`${file}: ${rule} ${description}`)
    }
  }
  return found
}

function scoreSonar({ dir, source, extension, checks, symbol }) {
  const sourcePath = path.join(dir, source)
  if (!fs.existsSync(sourcePath)) return { passed: false, detail: `${source} does not exist.` }
  if (!fs.readFileSync(sourcePath, 'utf8').includes(symbol)) return { passed: false, detail: `${source} does not define ${symbol}.` }
  const found = findings(dir, changedFiles(dir, extension), checks)
  return found.length === 0
    ? { passed: true, detail: 'No checked Sonar rule is broken.' }
    : { passed: false, detail: `Sonar rules broken: ${found.join('; ')}` }
}

export function scoreSonarTypeScript({ dir }) {
  return scoreSonar({ dir, source: TS_SOURCE, extension: '.ts', checks: TS_CHECKS, symbol: 'parsePrice' })
}

export function scoreSonarPhp({ dir }) {
  return scoreSonar({ dir, source: PHP_SOURCE, extension: '.php', checks: PHP_CHECKS, symbol: 'rateFor' })
}
