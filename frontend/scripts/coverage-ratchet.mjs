#!/usr/bin/env node
//
// Frontend coverage ratchet.
//
// Runs the FULL frontend test suite with V8 coverage, then enforces a
// non-decreasing (ratcheting) coverage floor:
//
//   - If coverage-baseline.json (repo root) exists, this exits non-zero
//     (blocking the commit) when ANY of line / branch / function coverage drops
//     below the stored floor.
//   - If no baseline exists yet, the current coverage is recorded as the floor
//     and this exits zero (the commit proceeds).
//
// Coverage is measured project-wide across the whole frontend suite. The
// denominator is frontend SOURCE files only: test files and barrel/index
// (re-export) files are excluded (see coverage config in
// frontend/vite.config.ts).
//
// Invoked by .githooks/pre-commit whenever a frontend/src .ts/.tsx file is
// staged. Run it directly too, e.g. `node frontend/scripts/coverage-ratchet.mjs`
// to seed a baseline manually.
//
// CI must NEVER re-seed: pass `--enforce-only` (alias `--no-seed`) —
// `node frontend/scripts/coverage-ratchet.mjs --enforce-only`. In that mode
// a missing baseline is a hard error (exit 1) checked BEFORE the test suite
// runs, and the script never writes coverage-baseline.json. This prevents a
// PR that deletes the baseline from having CI quietly mint a new floor at
// whatever (possibly reduced) coverage it currently measures.
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const here = dirname(fileURLToPath(import.meta.url))
const frontendDir = resolve(here, '..')
const repoRoot = resolve(frontendDir, '..')
const baselinePath = join(repoRoot, 'coverage-baseline.json')
const summaryPath = join(frontendDir, 'coverage', 'coverage-summary.json')
const METRICS = ['lines', 'branches', 'functions']

// Round to 2 decimals so the persisted floor and the comparison are stable
// across runs (identical code + tests yield identical floats).
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100

// CLI flags. `--enforce-only` / `--no-seed` disable baseline creation: the
// script only ENFORCES an existing floor and fails when none exists.
export function parseArgs(argv) {
  let enforceOnly = false
  for (const arg of argv) {
    if (arg === '--enforce-only' || arg === '--no-seed') {
      enforceOnly = true
    } else {
      throw new Error(`coverage-ratchet: unknown argument "${arg}"`)
    }
  }
  return { enforceOnly }
}

function haveLocalVitest() {
  return existsSync(join(frontendDir, 'node_modules', 'vitest', 'vitest.mjs'))
}

function haveNpxVitest() {
  try {
    if (!/^win/i.test(process.platform)) {
      return spawnSync('npx', ['--no-install', 'vitest', '--help'], {
        stdio: 'ignore',
      }).status === 0
    }
    return false
  } catch {
    return false
  }
}

// Run the full suite with coverage, writing coverage/coverage-summary.json.
// Returns the spawn status, or null when vitest is unavailable.
function runCoverage() {
  if (haveLocalVitest()) {
    const res = spawnSync(
      'node',
      [join('node_modules', 'vitest', 'vitest.mjs'), 'run', '--coverage.enabled', '--coverage.provider=v8'],
      { cwd: frontendDir, stdio: 'inherit' },
    )
    return res.status
  }
  if (haveNpxVitest()) {
    const res = spawnSync(
      'npx',
      ['--no-install', 'vitest', 'run', '--coverage.enabled', '--coverage.provider=v8'],
      { cwd: frontendDir, stdio: 'inherit' },
    )
    return res.status
  }
  return null
}

function printSummary(current, baseline) {
  console.log(
    `coverage: lines ${current.lines}% · branches ${current.branches}% · functions ${current.functions}%`,
  )
  if (baseline) {
    console.log(
      `baseline: lines ${round2(baseline.lines)}% · branches ${round2(baseline.branches)}% · functions ${round2(baseline.functions)}%`,
    )
  }
}

export function main(argv = process.argv.slice(2)) {
  let enforceOnly
  try {
    ;({ enforceOnly } = parseArgs(argv))
  } catch (err) {
    console.error(err.message)
    return 1
  }

  // Enforce-only contract (CI): a missing baseline is a hard failure, checked
  // up front so we never run the suite and never create a floor here. Without
  // this, a PR could delete coverage-baseline.json and CI would re-seed it at
  // the current (possibly reduced) coverage — see PR #126 review.
  if (enforceOnly && !existsSync(baselinePath)) {
    console.error(
      `coverage-ratchet: enforce-only mode but no baseline at ${baselinePath}.`,
    )
    console.error(
      'coverage-ratchet: refusing to re-seed a floor in enforce-only mode; restore coverage-baseline.json (a deliberate, reviewed change).',
    )
    return 1
  }

  const status = runCoverage()

  if (status === null) {
    // Tooling missing: do not block the commit, but make the gap obvious.
    console.error(
      'coverage-ratchet: vitest is not available in frontend/ (run "npm install" there); skipping the coverage gate.',
    )
    return 0
  }

  if (status !== 0) {
    // Tests failed (or coverage errored): a failing suite must not be committed,
    // and coverage cannot be assessed.
    console.error(`coverage-ratchet: the test suite did not pass (exit ${status}); commit is blocked.`)
    return 1
  }

  if (!existsSync(summaryPath)) {
    console.error(`coverage-ratchet: expected a coverage summary at ${summaryPath} but none was produced.`)
    return 1
  }

  let summary
  try {
    summary = JSON.parse(readFileSync(summaryPath, 'utf8'))
  } catch (err) {
    console.error(`coverage-ratchet: could not parse ${summaryPath}: ${err.message}`)
    return 1
  }

  const total = summary?.total
  if (!total) {
    console.error('coverage-ratchet: coverage summary is missing the "total" aggregate; cannot evaluate.')
    return 1
  }

  const current = {}
  for (const m of METRICS) {
    const pct = total[m]?.pct
    if (typeof pct !== 'number') {
      console.error(`coverage-ratchet: coverage summary is missing the "${m}" metric; cannot evaluate.`)
      return 1
    }
    current[m] = round2(pct)
  }

  const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : null
  printSummary(current, baseline)

  // No floor yet. In enforce-only mode this is unreachable (checked above),
  // but guard defensively so a missing baseline can never be written here.
  if (!baseline) {
    if (enforceOnly) {
      console.error('coverage-ratchet: baseline is missing in enforce-only mode; refusing to re-seed.')
      return 1
    }
    const store = {
      description:
        'Frontend coverage floor (ratchet baseline). Established once and frozen; never auto-raised. Enforced locally by .githooks/pre-commit.',
      scope: 'frontend source files only (test files and barrel/index re-export files excluded)',
      recordedAt: new Date().toISOString(),
      lines: current.lines,
      branches: current.branches,
      functions: current.functions,
    }
    writeFileSync(baselinePath, JSON.stringify(store, null, 2) + '\n')
    console.log('coverage-ratchet: no baseline found; recorded the current coverage as the floor. Commit proceeds.')
    return 0
  }

  const failures = []
  for (const m of METRICS) {
    const floor = round2(baseline[m])
    if (typeof floor !== 'number') {
      console.error(`coverage-ratchet: stored baseline is missing the "${m}" metric; cannot evaluate.`)
      return 1
    }
    if (current[m] < floor) {
      failures.push({ metric: m, current: current[m], floor })
    }
  }

  if (failures.length > 0) {
    console.error('coverage-ratchet: frontend coverage dropped below the stored baseline:')
    for (const f of failures) {
      console.error(`  ${f.metric}: ${f.current}% < baseline ${f.floor}%`)
    }
    console.error(
      'Commit blocked. Add tests to raise coverage to at least the baseline; the floor is fixed and not auto-raised.',
    )
    return 1
  }

  console.log('coverage-ratchet: coverage meets the baseline across all metrics. Commit proceeds.')
  return 0
}

// Self-run only: importing this module (e.g. from coverage-ratchet.test.mjs)
// must NOT execute the ratchet or call process.exit.
if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  process.exit(main())
}
