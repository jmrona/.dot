import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeToml } from './toml-merge.mjs'

const APP_CONFIG = `notify = ["/Apps/Sky", "turn-ended"]

[plugins."pdf@openai-primary-runtime"]
enabled = true

[mcp_servers.node_repl]
args = []
command = "/Apps/node_repl"

[desktop]
conversationDetailMode = "STEPS_COMMANDS"
`

const REPO_CONFIG = `# Managed by lab/promote.mjs.

model = "gpt-6.2-sol"
review_model = "gpt-6.3-astra"

[features]
omit_skill_descriptions = false

[mcp_servers.codebase-memory-mcp]
command = "/bin/cbm"
`

test('mergeToml keeps the keys and tables that the app wrote', () => {
  const { merged } = mergeToml(APP_CONFIG, REPO_CONFIG)
  assert.match(merged, /^notify = \["\/Apps\/Sky", "turn-ended"\]$/m)
  assert.match(merged, /\[plugins\."pdf@openai-primary-runtime"\]\nenabled = true/)
  assert.match(merged, /\[mcp_servers\.node_repl\]\nargs = \[\]\ncommand = "\/Apps\/node_repl"/)
  assert.match(merged, /\[desktop\]\nconversationDetailMode = "STEPS_COMMANDS"/)
})

test('mergeToml puts new root keys before the first table so TOML still reads them as root keys', () => {
  const { merged } = mergeToml(APP_CONFIG, REPO_CONFIG)
  const firstTable = merged.indexOf('\n[')
  assert.ok(merged.indexOf('model = "gpt-6.2-sol"') < firstTable)
  assert.ok(merged.indexOf('review_model = "gpt-6.3-astra"') < firstTable)
})

test('mergeToml appends the repository tables that the local file lacks', () => {
  const { merged, added } = mergeToml(APP_CONFIG, REPO_CONFIG)
  assert.match(merged, /\n\n\[features\]\nomit_skill_descriptions = false/)
  assert.match(merged, /\[mcp_servers\.codebase-memory-mcp\]\ncommand = "\/bin\/cbm"/)
  assert.ok(added.includes('features.omit_skill_descriptions'))
})

test('mergeToml replaces a local value of a managed key and reports the conflict', () => {
  const local = 'model = "gpt-6-luna"\n\n[features]\nomit_skill_descriptions = true\nother = 1\n'
  const { merged, conflicts } = mergeToml(local, REPO_CONFIG)
  assert.match(merged, /^model = "gpt-6\.2-sol"$/m)
  assert.doesNotMatch(merged, /gpt-6-luna/)
  assert.match(merged, /\[features\]\nomit_skill_descriptions = false\nother = 1/)
  assert.deepEqual(conflicts.map((conflict) => conflict.path).sort(), ['features.omit_skill_descriptions', 'model'])
})

test('mergeToml gives the same file when applied twice', () => {
  const once = mergeToml(APP_CONFIG, REPO_CONFIG).merged
  assert.equal(mergeToml(once, REPO_CONFIG).merged, once)
})

test('mergeToml refuses to replace a managed key whose local value spans several lines', () => {
  const local = 'model = """\ngpt\n"""\n'
  assert.throws(() => mergeToml(local, REPO_CONFIG), /over several lines/)
})
