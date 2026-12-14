import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

import {
  createLanguageRules,
  type ContextEvent,
  type LanguageRulesApi,
  type SessionEvent,
} from './index.ts'

async function createRulesDirectory(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'language-rules-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeLanguage(root, 'go', ['**/*.go'], 'GO RULES')
  await writeLanguage(root, 'php', ['**/*.php'], 'PHP RULES')
  await writeLanguage(root, 'typescript', ['**/*.ts'], 'TS RULES')
  return root
}

async function writeLanguage(
  root: string,
  language: string,
  globs: string[],
  body: string,
): Promise<void> {
  await mkdir(join(root, language), { recursive: true })
  await writeFile(join(root, language, 'coding-style.md'), `---\nglobs: ${globs.join(', ')}\n---\n${body}`)
}

interface ControlledStream {
  readonly events: AsyncIterable<SessionEvent>
  emit(event: SessionEvent): void
}

function createControlledStream(): ControlledStream {
  const queue: SessionEvent[] = []
  let wake: (() => void) | undefined
  async function* events(): AsyncGenerator<SessionEvent> {
    while (true) {
      const next = queue.shift()
      if (next) yield next
      else await new Promise<void>((resolve) => (wake = resolve))
    }
  }
  return {
    events: events(),
    emit(event) {
      queue.push(event)
      wake?.()
    },
  }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

async function registerPlugin(
  root: string,
  events: AsyncIterable<SessionEvent> = createControlledStream().events,
  get?: LanguageRulesApi['session']['get'],
): Promise<(event: ContextEvent) => Promise<void>> {
  let handler: ((event: ContextEvent) => Promise<void>) | undefined
  const api: LanguageRulesApi = {
    session: {
      async hook(name, registered) {
        assert.equal(name, 'context')
        handler = registered
      },
      get,
    },
    event: { subscribe: () => events },
  }
  await createLanguageRules(root).setup(api)
  assert.ok(handler)
  return handler
}

function eventWithCalls(...calls: Array<{ name: string; input: unknown }>): ContextEvent {
  return eventForSession('s1', ...calls)
}

function eventForSession(
  sessionID: string,
  ...calls: Array<{ name: string; input: unknown }>
): ContextEvent {
  return {
    sessionID,
    system: [],
    messages: [
      {
        role: 'assistant',
        content: calls.map((call, index) => ({ type: 'tool-call', id: `c${index}`, ...call })),
      },
    ],
  }
}

function systemTexts(event: ContextEvent): string[] {
  return event.system.map((part) => part.text)
}

test('injects the rules of a language the session has read a file of', async (t) => {
  const handler = await registerPlugin(await createRulesDirectory(t))
  const event = eventWithCalls({ name: 'read', input: { path: '/repo/main.go' } })

  await handler(event)

  assert.equal(systemTexts(event).length, 1)
  assert.match(systemTexts(event)[0] ?? '', /GO RULES/)
})

test('injects nothing when the session touched only unrelated files', async (t) => {
  const handler = await registerPlugin(await createRulesDirectory(t))
  const event = eventWithCalls({ name: 'read', input: { path: '/repo/README.md' } })

  await handler(event)

  assert.deepEqual(systemTexts(event), [])
})

test('injects one part per matched language in a stable order', async (t) => {
  const handler = await registerPlugin(await createRulesDirectory(t))
  const event = eventWithCalls(
    { name: 'edit', input: { filePath: '/repo/a.ts' } },
    { name: 'write', input: { file_path: '/repo/b.php' } },
    { name: 'read', input: { path: '/repo/c.php' } },
  )

  await handler(event)

  assert.match(systemTexts(event)[0] ?? '', /PHP RULES/)
  assert.match(systemTexts(event)[1] ?? '', /TS RULES/)
  assert.equal(systemTexts(event).length, 2)
})

test('injects the rules for a grep include pattern', async (t) => {
  const handler = await registerPlugin(await createRulesDirectory(t))
  const event = eventWithCalls({ name: 'grep', input: { pattern: 'main', include: '*.go' } })

  await handler(event)

  assert.match(systemTexts(event)[0] ?? '', /GO RULES/)
})

test('injects the rules again on every model call', async (t) => {
  const handler = await registerPlugin(await createRulesDirectory(t))
  const first = eventWithCalls({ name: 'read', input: { path: '/repo/main.go' } })
  const second = eventWithCalls({ name: 'read', input: { path: '/repo/main.go' } })

  await handler(first)
  await handler(second)

  assert.equal(systemTexts(second).length, 1)
})

test('injects nothing when the rules directory cannot be read', async () => {
  const handler = await registerPlugin('/nonexistent/language-rules-fixture')
  const event = eventWithCalls({ name: 'read', input: { path: '/repo/main.go' } })

  await handler(event)

  assert.deepEqual(systemTexts(event), [])
})

test('injects the rules of a language seen earlier when the messages hold no tool calls', async (t) => {
  const handler = await registerPlugin(await createRulesDirectory(t))
  await handler(eventForSession('s1', { name: 'read', input: { path: '/repo/main.go' } }))
  const afterCompaction = eventForSession('s1')

  await handler(afterCompaction)

  assert.match(systemTexts(afterCompaction)[0] ?? '', /GO RULES/)
})

test('keeps the rules of a language seen earlier alongside newly matched languages', async (t) => {
  const handler = await registerPlugin(await createRulesDirectory(t))
  await handler(eventForSession('s1', { name: 'read', input: { path: '/repo/main.go' } }))
  const later = eventForSession('s1', { name: 'read', input: { path: '/repo/a.php' } })

  await handler(later)

  assert.match(systemTexts(later)[0] ?? '', /GO RULES/)
  assert.match(systemTexts(later)[1] ?? '', /PHP RULES/)
})

test('withholds the rules of a language that only another session has seen', async (t) => {
  const handler = await registerPlugin(await createRulesDirectory(t))
  await handler(eventForSession('s1', { name: 'read', input: { path: '/repo/main.go' } }))
  const other = eventForSession('s2')

  await handler(other)

  assert.deepEqual(systemTexts(other), [])
})

test('forgets the languages of a session once it is deleted', async (t) => {
  const stream = createControlledStream()
  const handler = await registerPlugin(await createRulesDirectory(t), stream.events)
  await handler(eventForSession('s1', { name: 'read', input: { path: '/repo/main.go' } }))

  stream.emit({ type: 'session.deleted', data: { sessionID: 's1' } })
  await settle()
  const afterDeletion = eventForSession('s1')
  await handler(afterDeletion)

  assert.deepEqual(systemTexts(afterDeletion), [])
})

test('keeps the languages of a session when another session is deleted', async (t) => {
  const stream = createControlledStream()
  const handler = await registerPlugin(await createRulesDirectory(t), stream.events)
  await handler(eventForSession('s1', { name: 'read', input: { path: '/repo/main.go' } }))

  stream.emit({ type: 'session.deleted', data: { sessionID: 's2' } })
  await settle()
  const afterOtherDeletion = eventForSession('s1')
  await handler(afterOtherDeletion)

  assert.match(systemTexts(afterOtherDeletion)[0] ?? '', /GO RULES/)
})

test('still injects rules when subscribing to events throws', async (t) => {
  const throwingEvents: AsyncIterable<SessionEvent> = {
    [Symbol.asyncIterator]() {
      throw new Error('stream unavailable')
    },
  }
  const handler = await registerPlugin(await createRulesDirectory(t), throwingEvents)
  const event = eventForSession('s1', { name: 'read', input: { path: '/repo/main.go' } })

  await handler(event)
  await settle()

  assert.match(systemTexts(event)[0] ?? '', /GO RULES/)
})

test('keeps the languages of a session when an event other than deletion names it', async (t) => {
  const stream = createControlledStream()
  const handler = await registerPlugin(await createRulesDirectory(t), stream.events)
  await handler(eventForSession('s1', { name: 'read', input: { path: '/repo/main.go' } }))

  stream.emit({ type: 'session.updated', data: { sessionID: 's1' } })
  await settle()
  const afterUpdate = eventForSession('s1')
  await handler(afterUpdate)

  assert.match(systemTexts(afterUpdate)[0] ?? '', /GO RULES/)
})

test('handles a deletion that follows an event without data', async (t) => {
  const stream = createControlledStream()
  const handler = await registerPlugin(await createRulesDirectory(t), stream.events)
  await handler(eventForSession('s1', { name: 'read', input: { path: '/repo/main.go' } }))

  stream.emit({ type: 'session.deleted' })
  stream.emit({ type: 'session.deleted', data: { sessionID: 's1' } })
  await settle()
  const afterDeletion = eventForSession('s1')
  await handler(afterDeletion)

  assert.deepEqual(systemTexts(afterDeletion), [])
})

async function createProject(t: TestContext, files: string[]): Promise<string> {
  const project = await mkdtemp(join(tmpdir(), 'language-rules-project-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  for (const file of files) {
    await mkdir(join(project, file, '..'), { recursive: true })
    await writeFile(join(project, file), '')
  }
  return project
}

function emptyEvent(sessionID = 's1'): ContextEvent {
  return { sessionID, system: [], messages: [] }
}

test('injects the rules of the project manifests on the first call, before any tool call', async (t) => {
  const project = await createProject(t, ['go.mod', 'api/tsconfig.json'])
  const handler = await registerPlugin(await createRulesDirectory(t), undefined, async () => ({
    location: { directory: project },
  }))
  const event = emptyEvent()

  await handler(event)

  assert.equal(systemTexts(event).length, 2)
  assert.match(systemTexts(event)[0] ?? '', /GO RULES/)
  assert.match(systemTexts(event)[1] ?? '', /TS RULES/)
})

test('reads the manifests once per session', async (t) => {
  const project = await createProject(t, ['go.mod'])
  let lookups = 0
  const handler = await registerPlugin(await createRulesDirectory(t), undefined, async () => {
    lookups += 1
    return { location: { directory: project } }
  })

  await handler(emptyEvent())
  await handler(emptyEvent())

  assert.equal(lookups, 1)
})

test('keeps the system text identical between calls once the manifests seeded it', async (t) => {
  const project = await createProject(t, ['go.mod'])
  const handler = await registerPlugin(await createRulesDirectory(t), undefined, async () => ({
    location: { directory: project },
  }))
  const first = emptyEvent()
  const second = eventWithCalls({ name: 'read', input: { path: '/repo/main.go' } })

  await handler(first)
  await handler(second)

  assert.deepEqual(systemTexts(second), systemTexts(first))
})

test('still injects the rules of touched files when the session lookup fails', async (t) => {
  const handler = await registerPlugin(await createRulesDirectory(t), undefined, async () => {
    throw new Error('lookup failed')
  })
  const event = eventWithCalls({ name: 'read', input: { path: '/repo/main.go' } })

  await handler(event)

  assert.match(systemTexts(event)[0] ?? '', /GO RULES/)
})
