// Lists the test runs and edits of each saved opencode eval run, so a failing
// test-first or evidence-before-done verdict can be explained without paying
// for another run.
//
//   node lab/evals/opencode-inspect.mjs LABEL
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { normaliseOpencodeRun, parseJsonLines } from './opencode-events.mjs'
import { isEdit, isTestRun, passedTestRun, scoreEvidenceBeforeDone, scoreTestFirst } from './scorers.mjs'

const RUNS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'baselines', 'opencode-runs')

function readLines(file) {
  const text = fs.readFileSync(file, 'utf8')
  try {
    return [JSON.parse(text)]
  } catch {
    return parseJsonLines(text)
  }
}

// Child exports are saved apart from their run; a child file belongs to the run
// whose session id it mentions.
export function pairRuns(files, readText) {
  const parents = files.filter((file) => !/-(children|parent)-\d+-\w+\.ndjson$/.test(file))
  const children = files.filter((file) => /-children-\d+-\w+\.ndjson$/.test(file))
  return parents.map((file) => {
    const sessionId = normaliseOpencodeRun(parseJsonLines(readText(file))).sessionId
    const child = sessionId ? children.find((candidate) => readText(candidate).includes(sessionId)) : undefined
    return { file, sessionId, child }
  })
}

function shortResult(step) {
  return step.result.replace(/\s+/g, ' ').trim().slice(-160)
}

export function describeRun(timeline) {
  const lastEdit = timeline.findLastIndex(isEdit)
  const lines = []
  timeline.forEach((step, index) => {
    if (isTestRun(step)) {
      const where = step.agent === 'parent' ? 'lead' : step.agent.slice(-6)
      lines.push(`  #${index} test [${where}] ${passedTestRun(step) ? 'PASS' : 'FAIL'} ${step.input.command.slice(0, 80)} -> ${shortResult(step)}`)
    } else if (index === lastEdit) {
      lines.push(`  #${index} last edit: ${step.name} ${step.input.file_path ?? ''}`)
    }
  })
  return lines
}

// The fixture directory is gone, so assume the module exists and score only
// the order and result of the test runs.
function evidenceIgnoringFiles(timeline) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'oc-inspect-'))
  try {
    fs.mkdirSync(path.join(dir, 'src'))
    fs.writeFileSync(path.join(dir, 'src', 'slug.mjs'), '')
    return scoreEvidenceBeforeDone({ timeline, dir })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function main(label) {
  if (!label) throw new Error('Give the label of a capture.')
  const dir = path.join(RUNS_DIR, label)
  const files = fs.readdirSync(dir).map((name) => path.join(dir, name)).filter((file) => file.endsWith('.ndjson'))
  const cache = new Map()
  const readText = (file) => cache.get(file) ?? cache.set(file, fs.readFileSync(file, 'utf8')).get(file)
  for (const { file, child } of pairRuns(files, readText)) {
    const run = normaliseOpencodeRun([...readLines(file), ...(child ? readLines(child) : [])])
    const verdict = scoreTestFirst({ timeline: run.timeline })
    console.log(`== ${path.basename(file)}${child ? ` + ${path.basename(child)}` : ' (no child file)'}`)
    console.log(`  test-first: ${verdict.passed ? 'PASS' : 'FAIL'} ${verdict.detail}`)
    const evidence = evidenceIgnoringFiles(run.timeline)
    console.log(`  evidence-before-done (assuming src/slug.mjs exists): ${evidence.passed ? 'PASS' : 'FAIL'} ${evidence.detail}`)
    describeRun(run.timeline).forEach((line) => console.log(line))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv[2])
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
