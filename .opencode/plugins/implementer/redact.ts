import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type Redactor = (text: string) => string

export const REDACTED = '[REDACTED]'

// A known value shorter than this is too likely to match ordinary text, such as "true" or a port.
const MIN_SECRET_LENGTH = 8

// The name of an environment variable or .env key that holds a secret. Parts are separated by
// underscores, so GIT_AUTHOR_NAME does not match AUTH and MONKEY does not match KEY.
const SECRET_NAME = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PASS|CREDENTIALS?|COOKIE|DSN|AUTH|KEY|APIKEY|PAT)(?:_|$)|(?:^|_)(?:DATABASE|DB|CONNECTION|REDIS|MONGO|POSTGRES|MYSQL)_?(?:URL|URI|STRING)(?:_|$)/i

// Names that match the pattern above but never hold a secret.
const NOT_SECRET_NAMES: ReadonlySet<string> = new Set(['PWD', 'OLDPWD', 'SSH_AUTH_SOCK', 'GPG_AGENT_INFO'])

// .env files that document variables instead of holding values.
const TEMPLATE_ENV_FILE = /\.(?:example|sample|template|dist|defaults)$/i
const ENV_FILE = /^\.env(?:\..+)?$/

interface Pattern {
  readonly regex: RegExp
  readonly replace: string | ((match: string, ...groups: string[]) => string)
}

// Formats that identify a secret without knowing its value. Each keeps the label that tells a
// reader what was there, such as the URL scheme and user, and hides only the secret part.
const PATTERNS: readonly Pattern[] = [
  { regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, replace: `-----BEGIN PRIVATE KEY----- ${REDACTED} -----END PRIVATE KEY-----` },
  { regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: REDACTED },
  { regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, replace: REDACTED },
  { regex: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, replace: REDACTED },
  { regex: /\bglpat-[A-Za-z0-9_-]{20,}/g, replace: REDACTED },
  { regex: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, replace: REDACTED },
  { regex: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, replace: REDACTED },
  { regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, replace: REDACTED },
  { regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: REDACTED },
  { regex: /\bAIza[0-9A-Za-z_-]{35}\b/g, replace: REDACTED },
  { regex: /\bnpm_[A-Za-z0-9]{36}\b/g, replace: REDACTED },
  { regex: /\b(Bearer|Basic|Token)(\s+)[A-Za-z0-9._~+/=-]{12,}/gi, replace: (_match, scheme: string, space: string) => `${scheme}${space}${REDACTED}` },
  { regex: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, replace: (_match, prefix: string) => `${prefix}${REDACTED}@` },
  {
    regex: /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|credential)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi,
    replace: (_match, key: string, separator: string) => `${key}${separator}${REDACTED}`,
  },
]

export function isSecretName(name: string): boolean {
  return !NOT_SECRET_NAMES.has(name.toUpperCase()) && SECRET_NAME.test(name)
}

function usableSecret(value: string | undefined): value is string {
  if (value === undefined) return false
  const trimmed = value.trim()
  return trimmed.length >= MIN_SECRET_LENGTH && !trimmed.startsWith('/')
}

export function secretsFromEnvironment(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env).flatMap(([name, value]) => (isSecretName(name) && usableSecret(value) ? [value.trim()] : []))
}

function unquote(value: string): string {
  const trimmed = value.trim()
  const quote = trimmed[0]
  if ((quote === '"' || quote === "'") && trimmed.endsWith(quote) && trimmed.length >= 2) return trimmed.slice(1, -1)
  return trimmed.replace(/\s+#.*$/, '')
}

export function secretsFromEnvText(text: string): string[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/)
    if (!match) return []
    const value = unquote(match[2])
    return isSecretName(match[1]) && usableSecret(value) ? [value] : []
  })
}

export function secretsFromEnvFiles(directory: string): string[] {
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return []
  }
  return names
    .filter((name) => ENV_FILE.test(name) && !TEMPLATE_ENV_FILE.test(name))
    .flatMap((name) => {
      try {
        return secretsFromEnvText(readFileSync(join(directory, name), 'utf8'))
      } catch {
        return []
      }
    })
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// The output tail can start in the middle of a secret, so the start of the text is checked for
// the end of each known value as well.
function redactLeadingFragment(text: string, secrets: readonly string[]): string {
  for (const secret of secrets) {
    for (let start = 1; secret.length - start >= MIN_SECRET_LENGTH; start += 1) {
      const fragment = secret.slice(start)
      if (text.startsWith(fragment)) return `${REDACTED}${text.slice(fragment.length)}`
    }
  }
  return text
}

export function createRedactor(secrets: Iterable<string>): Redactor {
  const known = [...new Set(secrets)].filter((secret) => secret.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length)
  const exact = known.length === 0 ? null : new RegExp(known.map(escapeRegExp).join('|'), 'g')
  return (text) => {
    if (text === '') return text
    let redacted = exact === null ? text : text.replace(exact, REDACTED)
    redacted = redactLeadingFragment(redacted, known)
    for (const { regex, replace } of PATTERNS) {
      redacted = typeof replace === 'string' ? redacted.replace(regex, replace) : redacted.replace(regex, replace)
    }
    return redacted
  }
}

export function redactorFor(directory: string, env: NodeJS.ProcessEnv = process.env): Redactor {
  return createRedactor([...secretsFromEnvironment(env), ...secretsFromEnvFiles(directory)])
}
