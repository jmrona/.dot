import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { posix } from 'node:path'
import { promisify } from 'node:util'

const runGit = promisify(execFile)
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--binary']
const MAX_EVIDENCE_BYTES = 64 * 1024 * 1024
const MAX_TIMER_MS = 2 ** 31 - 1
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export interface EvidenceInput {
  readonly directory: string
  readonly baseSha: string
  readonly writes: readonly string[]
  readonly timeoutSeconds: number
  readonly signal?: AbortSignal
  readonly canStartOperation?: () => boolean
}

interface Collection {
  readonly signal: AbortSignal
  readonly canStartOperation: EvidenceInput['canStartOperation']
  remainingBytes: number
  filterOverrides: readonly string[]
}

interface GitOutput {
  readonly stdout: Buffer
  readonly stderr: Buffer
}

type GitFailure = NodeJS.ErrnoException & GitOutput
type OutputKind = 'metadata' | 'patch' | 'addition'

function startDeadline(controller: AbortController, deadline: number, error: Error): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  function schedule(): void {
    const remaining = deadline - performance.now()
    if (remaining <= 0) controller.abort(error)
    else timer = setTimeout(schedule, Math.min(remaining, MAX_TIMER_MS))
  }
  schedule()
  return () => clearTimeout(timer)
}

async function withDeadline(input: EvidenceInput, collect: (collection: Collection) => Promise<string>): Promise<string> {
  const controller = new AbortController()
  const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal
  signal.throwIfAborted()
  const deadline = performance.now() + input.timeoutSeconds * 1000
  const error = new Error(`Review evidence collection timed out after ${input.timeoutSeconds} seconds. Narrow writes or increase childTimeoutSeconds.`)
  const clear = startDeadline(controller, deadline, error)
  const aborted = Promise.withResolvers<never>()
  const onAbort = (): void => aborted.reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    signal.throwIfAborted()
    const evidence = await Promise.race([
      collect({ signal, canStartOperation: input.canStartOperation, remainingBytes: MAX_EVIDENCE_BYTES, filterOverrides: [] }), aborted.promise,
    ])
    if (performance.now() >= deadline) throw error
    return evidence
  } finally {
    clear()
    signal.removeEventListener('abort', onAbort)
  }
}

function failedGit(args: readonly string[], stderr: Buffer, fallback: string): Error {
  const detail = stderr.subarray(0, 512).toString('utf8').trim().split('\n')[0] || fallback
  return new Error(`Git ${args[0]} could not collect complete evidence: ${detail}. Check the worktree, base SHA and path permissions.`)
}

function outputFromFailure(args: readonly string[], kind: OutputKind, error: GitFailure): GitOutput {
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    const target = kind === 'metadata' ? 'Git metadata' : 'Combined review evidence'
    throw new Error(`${target} exceeds 64 MiB. Narrow the task writes before retrying.`)
  }
  if (kind === 'addition' && Number(error.code) === 1 && error.stdout.length > 0 && error.stderr.length === 0) return error
  throw failedGit(args, error.stderr, error.code ?? 'Git failed')
}

function decodeOutput(output: Buffer): string {
  try {
    return UTF8.decode(output)
  } catch {
    throw new Error('Git returned non-UTF-8 evidence. Check the scoped path names and mark non-UTF-8 file contents as binary.')
  }
}

function requireOperationAdmission(collection: Collection): void {
  collection.signal.throwIfAborted()
  if (collection.canStartOperation?.() === false) {
    throw new Error('Review evidence collection stopped at the wave drain cutoff.')
  }
}

async function git(collection: Collection, directory: string, args: readonly string[], kind: OutputKind = 'metadata'): Promise<string> {
  const countsTowardsLimit = kind !== 'metadata'
  const flags = ['--no-pager', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...collection.filterOverrides]
  requireOperationAdmission(collection)
  const result = await runGit('git', [...flags, ...args], {
    cwd: directory, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
    encoding: 'buffer', maxBuffer: countsTowardsLimit ? collection.remainingBytes : MAX_EVIDENCE_BYTES,
    signal: collection.signal, killSignal: 'SIGKILL',
  }).catch((error: GitFailure) => {
    collection.signal.throwIfAborted()
    return outputFromFailure(args, kind, error)
  })
  collection.signal.throwIfAborted()
  if (result.stderr.length > 0) throw failedGit(args, result.stderr, 'Git warned about incomplete evidence')
  if (countsTowardsLimit) collection.remainingBytes -= result.stdout.length
  return decodeOutput(result.stdout)
}

export function normaliseEvidencePath(path: string): string | undefined {
  const normalised = typeof path === 'string' ? posix.normalize(path).replace(/\/$/, '') : ''
  if (!path || !normalised || posix.isAbsolute(path) || path.includes('\0') || normalised === '..' || normalised.startsWith('../')) {
    return undefined
  }
  return normalised
}

function requireEvidencePath(path: string): string {
  const normalised = normaliseEvidencePath(path)
  if (normalised === undefined) throw new Error(`Use a valid worktree-relative path instead of ${JSON.stringify(path)}.`)
  return normalised
}

export function isWithinEvidenceScope(path: string, scope: string): boolean {
  return scope === '.' || path === scope || path.startsWith(`${scope}/`)
}

function section(title: string, patch: string): string {
  return `### ${title}\n${patch || '(none)\n'}`
}

function nulRecords(output: string): string[] {
  if (output === '') return []
  if (!output.endsWith('\0')) throw new Error('Git returned an incomplete record list. Check the repository and retry.')
  return output.slice(0, -1).split('\0')
}

async function filterOverrides(collection: Collection, directory: string): Promise<string[]> {
  const keys = nulRecords(await git(collection, directory, ['config', '--null', '--name-only', '--list']))
  const drivers = new Set(keys
    .filter((key) => /^filter\..+\.(?:clean|process|required)$/s.test(key))
    .map((key) => key.slice(0, key.lastIndexOf('.'))))
  return [...drivers].flatMap((driver) => {
    if (driver.includes('=')) throw new Error(`Cannot disable Git filter ${JSON.stringify(driver)}. Remove it from Git configuration or use a plain worktree.`)
    return ['-c', `${driver}.clean=`, '-c', `${driver}.process=`, '-c', `${driver}.required=false`]
  })
}

async function validateParents(collection: Collection, directory: string, path: string, checked = new Set<string>()): Promise<void> {
  const parts = requireEvidencePath(path).split('/')
  let parent = ''
  for (const part of parts.slice(0, -1)) {
    collection.signal.throwIfAborted()
    parent = posix.join(parent, part)
    if (checked.has(parent)) continue
    requireOperationAdmission(collection)
    const status = await lstat(posix.join(directory, parent)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (status?.isSymbolicLink()) throw new Error(`Cannot collect evidence through symlinked parent ${JSON.stringify(parent)}. Review the link itself or change the scope.`)
    if (!status?.isDirectory()) return
    checked.add(parent)
  }
}

async function validateTrackedParents(collection: Collection, directory: string, writes: readonly string[]): Promise<void> {
  const entries = nulRecords(await git(collection, directory, ['ls-files', '--cached', '--stage', '-z', '--', ...writes]))
  const checked = new Set<string>()
  for (const path of writes) await validateParents(collection, directory, path, checked)
  for (const entry of entries) {
    const separator = entry.indexOf('\t')
    const stage = entry.slice(0, separator).match(/^[0-7]{6} [0-9a-f]+ ([0-3])$/)?.[1]
    if (stage === undefined) throw new Error('Git returned a malformed index entry. Check the index before retrying.')
    const path = entry.slice(separator + 1)
    if (stage !== '0') throw new Error(`Cannot review unmerged index path ${JSON.stringify(path)}. Resolve the conflict before retrying.`)
    await validateParents(collection, directory, path, checked)
  }
}

async function untrackedPatch(collection: Collection, directory: string, path: string): Promise<string> {
  await validateParents(collection, directory, path)
  requireOperationAdmission(collection)
  const status = await lstat(posix.join(directory, requireEvidencePath(path)))
  if (!status.isFile() && !status.isSymbolicLink()) {
    throw new Error(`Unsupported untracked path ${JSON.stringify(path)}. Narrow writes to ordinary files and symlinks.`)
  }
  const patch = await git(collection, directory, ['diff', '--no-index', ...DIFF_FLAGS, '--', '/dev/null', path === '-' ? './-' : path], 'addition')
  await validateParents(collection, directory, path)
  if (!patch) throw new Error(`Git did not produce an addition for ${JSON.stringify(path)}. Check that the path still exists.`)
  return patch
}

async function collectUntracked(collection: Collection, directory: string, writes: readonly string[]): Promise<string> {
  const patches: string[] = []
  const paths = nulRecords(await git(collection, directory, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...writes]))
  for (const path of paths) patches.push(await untrackedPatch(collection, directory, path))
  return patches.join('')
}

async function collectSections(input: EvidenceInput, collection: Collection): Promise<string> {
  const writes = input.writes.map(requireEvidencePath)
  let staged = ''
  let unstaged = ''
  let untracked = ''
  if (writes.length > 0) {
    const directory = (await git(collection, input.directory, ['rev-parse', '--show-toplevel'])).slice(0, -1)
    const base = (await git(collection, directory, ['rev-parse', '--verify', '--end-of-options', `${input.baseSha}^{commit}`])).trim()
    collection.filterOverrides = await filterOverrides(collection, directory)
    await validateTrackedParents(collection, directory, writes)
    staged = await git(collection, directory, ['diff', ...DIFF_FLAGS, '--cached', base, '--', ...writes], 'patch')
    unstaged = await git(collection, directory, ['diff', ...DIFF_FLAGS, '--', ...writes], 'patch')
    untracked = await collectUntracked(collection, directory, writes)
  }
  return [
    section('Wave base to Git index', staged), section('Git index to working tree', unstaged),
    section('Non-ignored untracked additions', untracked),
  ].join('\n')
}

export function collectReviewEvidence(input: EvidenceInput): Promise<string> {
  return withDeadline(input, (collection) => collectSections(input, collection))
}
