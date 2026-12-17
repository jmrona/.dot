import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, it } from 'node:test'

const AGENTS_MD = fs.readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8')

function bulletStartingWith(text, start) {
  const line = text.split('\n').find((candidate) => candidate.startsWith(`- **${start}`))
  assert.ok(line, `no bullet starts with "${start}"`)
  return line
}

describe('AGENTS.md testing rule', () => {
  // The Codex evals failed test-first when the first run of a new test died
  // on a missing module and Codex took that as the red step.
  it('says how to turn a load error into a failure on an assertion', () => {
    const rule = bulletStartingWith(AGENTS_MD, 'No production code without a failing test first.')
    assert.match(rule, /stub/)
    assert.match(rule, /fail(s)? on an assertion/)
    assert.match(rule, /before (you write|writing) the (real )?implementation/)
  })
})
