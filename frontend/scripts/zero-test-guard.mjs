#!/usr/bin/env node
//
// Zero-test-file guard (issue #119).
//
// Fails the run (non-zero exit) when ANY *.test.{ts,tsx,js,jsx,mjs} file under
// frontend/src:
//   - is missing from the vitest results (the file never ran), or
//   - collected 0 tests (the documented silent-skip hazard: a file whose
//     vitest environment is unavailable — e.g. `// @vitest-environment happy-dom`
//     with happy-dom missing — collects 0 tests while the suite still reports
//     "N files / M tests pass"),
// OR the vitest suite itself failed:
//   - self-run mode: vitest's own exit code is non-zero, or
//   - results-file mode: the loaded report reports success=false /
//     numFailedTests > 0 / numFailedTestSuites > 0 / failed assertions.
//
// Usage:
//   node frontend/scripts/zero-test-guard.mjs                # runs vitest itself
//   node frontend/scripts/zero-test-guard.mjs <results.json> # check an existing vitest JSON-reporter output
//
// With no argument the script runs the full suite with the JSON reporter
// (same invocation as CI: `vitest run --reporter=json --outputFile.json=...`)
// and forwards vitest's own exit code semantics: a test failure fails the
// guard too. In CI the results file is produced by the vitest step and passed
// in here (see .github/workflows/ci.yml once the CI workflow lands — the
// results-file invocation is unchanged either way).
//
// Discovery contract (identical to PR #126's guard, which is the CI entry
// point): every *.test.{ts,tsx,js,jsx,mjs} file under frontend/src, skipping
// node_modules and hidden (dot-prefixed) directories. JS test files are
// guarded too, so this remains a true superset of #126's variant when the two
// are reconciled at merge time.
//
// Exit codes:
//   0  every test file ran and collected at least one test; the suite passed
//   1  a test file collected 0 tests, is missing from the results, or the
//      suite itself failed
//   2  usage/setup error (vitest unavailable, results unreadable)
import { spawnSync } from 'node:child_process'
import { readdirSync, existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve, relative, sep } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const frontendDir = resolve(here, '..')
const srcDir = join(frontendDir, 'src')
const resultsArg = process.argv[2] ?? null
const resultsPath = join(frontendDir, 'vitest-results.json')

const TEST_FILE_RE = /\.test\.(ts|tsx|js|jsx|mjs)$/

// --- 1. Pure helpers (exported for the regression tests) --------------------

// Every *.test.{ts,tsx,js,jsx,mjs} file under `dir`, skipping node_modules
// and hidden (dot-prefixed) directories at every depth.
export function findTestFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...findTestFiles(full))
    } else if (TEST_FILE_RE.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

// Suite failure, derived from the loaded vitest JSON report — the path used in
// results-file mode, where vitest's own exit code is unavailable. Returns a
// human-readable reason, or null when the report says the suite passed.
export function getSuiteFailure(report) {
  if (report == null || typeof report !== 'object') return 'report is not an object'
  if (report.success === false) return 'report reports success=false'
  const failedTests = Number(report.numFailedTests) || 0
  if (failedTests > 0) return `report reports ${failedTests} failed test(s)`
  const failedSuites = Number(report.numFailedTestSuites) || 0
  if (failedSuites > 0) return `report reports ${failedSuites} failed test suite(s)`
  let failedAssertions = 0
  for (const tr of report.testResults ?? []) {
    for (const a of tr?.assertionResults ?? []) {
      if (a?.status === 'failed') failedAssertions++
    }
  }
  if (failedAssertions > 0) return `report reports ${failedAssertions} failed assertion(s)`
  return null
}

// Normalize a vitest-reported file path to a frontend/-relative posix path.
function toFrontendRelative(p, frontendDir) {
  return relative(frontendDir, resolve(frontendDir, p)).split(sep).join('/')
}

// Vitest reports absolute (or cwd-relative) file paths in `testResults[].name`;
// normalize both sides to paths relative to frontend/ for comparison. Key is
// the frontend-relative path; value is the collected assertion count.
export function collectedByFile(report, frontendDir) {
  const map = new Map()
  for (const tr of report?.testResults ?? []) {
    const name = tr?.name ?? tr?.location?.[0]?.file ?? ''
    if (!name) continue
    const key = toFrontendRelative(name, frontendDir)
    const count = Array.isArray(tr?.assertionResults) ? tr.assertionResults.length : 0
    map.set(key, (map.get(key) ?? 0) + count)
  }
  return map
}

// Cross-check an on-disk test-file list against the report. `files` are
// absolute paths. Returns { missing, zero, stale } (frontend-relative keys):
//   missing — on disk, absent from the report (never ran)
//   zero    — in the report, with 0 collected assertions
//   stale   — in the report, no longer on disk (result entries for deleted
//             files are stale output, not a silent skip; warn, don't fail)
export function analyzeReport(report, files, frontendDir) {
  const collected = collectedByFile(report, frontendDir)
  const missing = []
  const zero = []
  const onDisk = new Set()
  for (const file of files) {
    const key = toFrontendRelative(file, frontendDir)
    onDisk.add(key)
    if (!collected.has(key)) {
      missing.push(key)
    } else if ((collected.get(key) ?? 0) === 0) {
      zero.push(key)
    }
  }
  // Stale = a result entry for a file that used to live under src/ but is no
  // longer on disk (mirrors the #126 guard's behavior). Report entries for
  // non-src test files (e.g. scripts/ fixtures) are out of scope, not stale.
  const srcPrefix = toFrontendRelative(join(frontendDir, 'src'), frontendDir) + '/'
  const stale = [...collected.keys()].filter((k) => k.startsWith(srcPrefix) && !onDisk.has(k))
  return { missing, zero, stale }
}

// --- 2. CLI -----------------------------------------------------------------

async function main() {
  // --- 2.1 Produce (or read) the vitest JSON report ----------------------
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
      [vitestBin, 'run', '--reporter=json', `--outputFile.json=${resultsPath}`],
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

  let report
  try {
    report = JSON.parse(readFileSync(resultsArg ?? resultsPath, 'utf8'))
  } catch (err) {
    console.error(`zero-test-guard: cannot parse vitest results: ${err.message}`)
    process.exit(2)
  }
  if (!Array.isArray(report?.testResults)) {
    console.error('zero-test-guard: results have no testResults array (not a vitest JSON report?).')
    process.exit(2)
  }

  // --- 2.2 The suite itself must have passed ------------------------------
  if (vitestStatus !== 0) {
    console.error(`\nzero-test-guard: the vitest suite itself failed (exit ${vitestStatus}); guard cannot pass.`)
    process.exit(1)
  }
  // Results-file mode never sees vitest's exit code, so the suite-failure
  // contract is derived from the loaded report. In self-run mode this is a
  // belt-and-braces check on the same report.
  const suiteFailure = getSuiteFailure(report)
  if (suiteFailure) {
    console.error(`\nzero-test-guard: the vitest suite itself failed (${suiteFailure}); guard cannot pass.`)
    process.exit(1)
  }

  // --- 2.3 Enumerate every test file under frontend/src -------------------
  if (!existsSync(srcDir)) {
    console.error(`zero-test-guard: src directory not found: ${srcDir} — wrong cwd?`)
    process.exit(2)
  }
  const testFiles = findTestFiles(srcDir)
  if (testFiles.length === 0) {
    console.error(`zero-test-guard: no test files found under ${srcDir} — wrong cwd?`)
    process.exit(2)
  }

  // --- 2.4 Cross-check the results against the file list ------------------
  const { missing, zero, stale } = analyzeReport(report, testFiles, frontendDir)

  for (const key of stale) {
    console.warn(`zero-test-guard: warning: result for missing file ${key} (stale output?)`)
  }

  if (missing.length > 0 || zero.length > 0) {
    console.error('\nzero-test-guard: FAILING — test files that ran with 0 collected tests:')
    for (const f of missing) console.error(`  - ${f}  (MISSING from vitest results — silently skipped?)`)
    for (const f of zero) console.error(`  - ${f}  (0 tests collected — environment/collect error?)`)
    console.error(
      '\nA *.test.{ts,tsx,js,jsx,mjs} file that collects 0 tests usually means its vitest environment\n' +
        '(e.g. happy-dom) is missing or misconfigured. Fix the dependency/config; do not\n' +
        'delete the file. See issue #119.',
    )
    process.exit(1)
  }

  console.log(
    `zero-test-guard: OK — all ${testFiles.length} test file(s) under frontend/src ran and collected >0 tests.`,
  )
  process.exit(0)
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  await main()
}
