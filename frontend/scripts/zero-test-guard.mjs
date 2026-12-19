#!/usr/bin/env node
//
// Zero-test-file guard (issue #119).
//
// Fails the run (non-zero exit) when ANY *.test.ts / *.test.tsx file under
// frontend/src collects 0 tests. The documented hazard: a file whose
// vitest environment is unavailable (e.g. `// @vitest-environment happy-dom`
// when happy-dom is missing from node_modules) silently collects 0 tests —
// the suite still reports "N files / M tests pass" and only a bare "Errors 1"
// hints at it. A green-looking run that quietly skips a file is a false
// negative; this guard turns it into a hard failure.
//
// Usage:
//   node frontend/scripts/zero-test-guard.mjs                # runs vitest itself
//   node frontend/scripts/zero-test-guard.mjs <results.json> # check an existing vitest JSON-reporter output
//
// With no argument the script runs the full suite with the JSON reporter
// (same invocation as CI: `vitest run --reporter=json --outputFile.json=...`)
// and forwards vitest's own exit code semantics: a test failure fails the
// guard too. In CI the results file is produced by the vitest step and
// passed in here (see .github/workflows/ci.yml once the CI workflow lands).
//
// Exit codes:
//   0  every test file ran and collected at least one test
//   1  a test file collected 0 tests, is missing from the results, or the
//      suite itself failed
//   2  usage/setup error (vitest unavailable, results unreadable)
import { spawnSync } from 'node:child_process'
import { readdirSync, existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve, relative, sep } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const frontendDir = resolve(here, '..')
const srcDir = join(frontendDir, 'src')
const resultsArg = process.argv[2] ?? null
const resultsPath = join(frontendDir, 'vitest-results.json')

// --- 1. Produce (or read) the vitest JSON report ---------------------------

let vitestStatus = 0

if (resultsArg) {
  if (!existsSync(resultsArg)) {
    console.error(`zero-test-guard: results file not found: ${resultsArg}`)
    process.exit(2)
  }
} else {
  const vitestBin = join(frontendDir, 'node_modules', 'vitest', 'vitest.mjs')
  if (!existsSync(vitestBin)) {
    console.error('zero-test-guard: vitest is not installed in frontend/ (run npm ci there first).')
    process.exit(2)
  }
  const res = spawnSync(
    'node',
    [
      vitestBin,
      'run',
      '--reporter=json',
      `--outputFile.json=${resultsPath}`,
    ],
    { cwd: frontendDir, stdio: 'inherit' },
  )
  if (res.error || res.status === null) {
    console.error(`zero-test-guard: failed to run vitest: ${res.error?.message ?? 'no exit status'}`)
    process.exit(2)
  }
  vitestStatus = res.status
  if (!existsSync(resultsPath)) {
    console.error('zero-test-guard: vitest produced no JSON report (unexpected).')
    process.exit(2)
  }
}

// --- 2. Enumerate every test file under frontend/src -----------------------

function findTestFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...findTestFiles(full))
    } else if (/\.test\.(ts|tsx)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

const testFiles = findTestFiles(srcDir)
if (testFiles.length === 0) {
  console.error(`zero-test-guard: no *.test.ts(x) files found under ${srcDir} — wrong cwd?`)
  process.exit(2)
}

// --- 3. Cross-check the results against the file list ----------------------

let report
try {
  report = JSON.parse(readFileSync(resultsArg ?? resultsPath, 'utf8'))
} catch (err) {
  console.error(`zero-test-guard: cannot parse vitest results: ${err.message}`)
  process.exit(2)
}

const testResults = Array.isArray(report.testResults) ? report.testResults : null
if (!testResults) {
  console.error('zero-test-guard: results have no testResults array (not a vitest JSON report?).')
  process.exit(2)
}

// Vitest reports absolute (or cwd-relative) file paths in `testResults[].name`;
// normalize both sides to paths relative to frontend/ for comparison.
const rel = (p) => relative(frontendDir, resolve(frontendDir, p)).split(sep).join('/')
const collectedByFile = new Map()
for (const tr of testResults) {
  const key = rel(tr.name ?? tr.location?.[0]?.file ?? '')
  const count = Array.isArray(tr.assertionResults) ? tr.assertionResults.length : 0
  collectedByFile.set(key, (collectedByFile.get(key) ?? 0) + count)
}

const zeroFiles = []
const missingFiles = []
for (const file of testFiles) {
  const key = rel(file)
  if (!collectedByFile.has(key)) {
    missingFiles.push(key)
  } else if ((collectedByFile.get(key) ?? 0) === 0) {
    zeroFiles.push(key)
  }
}

// --- 4. Fail loudly ---------------------------------------------------------

if (vitestStatus !== 0) {
  console.error(`\nzero-test-guard: the vitest suite itself failed (exit ${vitestStatus}); guard cannot pass.`)
  process.exit(1)
}

if (missingFiles.length > 0 || zeroFiles.length > 0) {
  console.error('\nzero-test-guard: FAILING — test files that ran with 0 collected tests:')
  for (const f of missingFiles) console.error(`  - ${f}  (MISSING from vitest results — silently skipped?)`)
  for (const f of zeroFiles) console.error(`  - ${f}  (0 tests collected — environment/collect error?)`)
  console.error(
    '\nA *.test.ts(x) file that collects 0 tests usually means its vitest environment\n' +
      '(e.g. happy-dom) is missing or misconfigured. Fix the dependency/config; do not\n' +
      'delete the file. See issue #119.',
  )
  process.exit(1)
}

console.log(
  `zero-test-guard: OK — all ${testFiles.length} test file(s) under frontend/src ran and collected >0 tests.`,
)
process.exit(0)