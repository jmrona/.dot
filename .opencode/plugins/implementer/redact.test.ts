import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createRedactor, isSecretName, REDACTED, redactorFor, secretsFromEnvironment, secretsFromEnvFiles, secretsFromEnvText } from './redact.ts'

const plain = createRedactor([])

test('recognises secret variable names by their parts', () => {
  for (const name of ['GITHUB_TOKEN', 'OPENAI_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'DB_PASSWORD', 'SESSION_COOKIE', 'SENTRY_DSN', 'DATABASE_URL', 'AWS_SECRET_ACCESS_KEY', 'NPM_AUTH', 'apiKey']) {
    assert.equal(isSecretName(name), true, name)
  }
  for (const name of ['PATH', 'HOME', 'PWD', 'OLDPWD', 'SSH_AUTH_SOCK', 'GIT_AUTHOR_NAME', 'MONKEY_MODE', 'KEYBOARD', 'NODE_ENV', 'PASSTHROUGH_MODE']) {
    assert.equal(isSecretName(name), false, name)
  }
})

test('takes secret values from the environment, skipping short values and paths', () => {
  const secrets = secretsFromEnvironment({
    GITHUB_TOKEN: 'ghs_value_from_env_1234',
    SHORT_TOKEN: 'abc',
    KEY_FILE_PASS: '/Users/someone/key.pem',
    HOME: '/Users/someone',
    PLAIN: 'not-a-secret-value',
  })
  assert.deepEqual(secrets, ['ghs_value_from_env_1234'])
})

test('reads secret values from .env text with export, quotes and comments', () => {
  const text = [
    '# comment',
    'export API_TOKEN="quoted-token-value"',
    "DB_PASSWORD='single-quoted-pass'",
    'SERVICE_KEY=unquoted-key-value # trailing comment',
    'PUBLIC_URL=https://example.test',
    'EMPTY_SECRET=',
  ].join('\n')
  assert.deepEqual(secretsFromEnvText(text), ['quoted-token-value', 'single-quoted-pass', 'unquoted-key-value'])
})

test('reads .env files in the directory but not their templates', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'redact-env-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, '.env'), 'ROOT_TOKEN=root-env-token-value\n')
  writeFileSync(join(directory, '.env.production.local'), 'REMOTE_SECRET=remote-secret-value\n')
  writeFileSync(join(directory, '.env.example'), 'ROOT_TOKEN=placeholder-token-value\n')
  writeFileSync(join(directory, 'env.txt'), 'OTHER_TOKEN=not-read-token-value\n')
  assert.deepEqual(secretsFromEnvFiles(directory).sort(), ['remote-secret-value', 'root-env-token-value'])
  assert.deepEqual(secretsFromEnvFiles(join(directory, 'missing')), [])
})

test('replaces every occurrence of a known value, longest first', () => {
  const redact = createRedactor(['supersecretvalue', 'supersecretvalue-extended'])
  assert.equal(redact('a supersecretvalue-extended b supersecretvalue c'), `a ${REDACTED} b ${REDACTED} c`)
})

test('replaces the end of a known value at the start of a truncated tail', () => {
  const redact = createRedactor(['0123456789abcdefghij'])
  assert.equal(redact('6789abcdefghij and then more'), `${REDACTED} and then more`)
  assert.equal(redact('ghij is too short to tell'), 'ghij is too short to tell')
})

test('replaces known token formats without knowing their values', () => {
  const cases: [string, string][] = [
    ['token ghp_abcdefghijklmnopqrstuvwxyz0123', `token ${REDACTED}`],
    ['github_pat_11ABCDEFG0123456789_abcdefghij', REDACTED],
    ['key sk-proj-abcdefghijklmnopqrstuvwx', `key ${REDACTED}`],
    ['sk-ant-api03-abcdefghijklmnopqrstuv', REDACTED],
    ['xoxb-1234567890-abcdefghij', REDACTED],
    ['AKIAABCDEFGHIJKLMNOP', REDACTED],
    ['npm_abcdefghijklmnopqrstuvwxyz0123456789', REDACTED],
    ['sk_live_abcdefghijklmnop1234', REDACTED],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk_LMNOP', REDACTED],
  ]
  for (const [input, expected] of cases) assert.equal(plain(input), expected, input)
})

test('keeps the label and hides only the secret part', () => {
  assert.equal(plain('Authorization: Bearer abcdefghijklmnop.qrs'), `Authorization: Bearer ${REDACTED}`)
  assert.equal(plain('postgres://app:hunter2hunter2@db.local:5432/app'), `postgres://app:${REDACTED}@db.local:5432/app`)
  assert.equal(plain('password=hunter2hunter2 next'), `password=${REDACTED} next`)
  assert.equal(plain('"client_secret": "abcdef123456"'), `"client_secret": "${REDACTED}"`)
  assert.equal(plain('-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----'), `-----BEGIN PRIVATE KEY----- ${REDACTED} -----END PRIVATE KEY-----`)
})

test('leaves ordinary test output alone', () => {
  const output = [
    '✓ tests/date.test.ts (12 tests) 34ms',
    'Test Files  3 passed (3)',
    'error TS2345: Argument of type string is not assignable',
    'https://example.test/path?query=1',
    'auth: true',
  ].join('\n')
  assert.equal(plain(output), output)
})

test('redactorFor combines the environment and the .env files of the directory', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'redact-dir-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, '.env'), 'FILE_TOKEN=value-from-env-file\n')
  const redact = redactorFor(directory, { ENV_SECRET: 'value-from-process-env' })
  assert.equal(redact('value-from-env-file value-from-process-env'), `${REDACTED} ${REDACTED}`)
})
