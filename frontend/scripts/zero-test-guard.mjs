#!/usr/bin/env node
//
// Zero-test-file guard (#114 / #119).
//
// Guards against silent test skips: a test file that exists on disk but
// collects 0 tests (e.g. an unresolvable `@vitest-environment` import such as
// a missing happy-dom) makes the suite LOOK green while nothing actually ran.
//
// Consumes the vitest JSON reporter output
//   npx vitest run --reporter=json --outputFile.json=<file>
// and fails (exit 1) when either:
//   - a *.test.ts(x) file under frontend/src is missing from the results
//     entirely (the file never ran), or
//   - a file in the results collected 0 assertions.
//
// Usage: node frontend/scripts/zero-test-guard.mjs [vitest-results.json]
// (defaults to frontend/vitest-results.json)
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, relative, resolve, sep } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const frontendDir = resolve(here, '..')
const resultsPath = resolve(process.argv[2] ?? join(frontendDir, 'vitest-results.json'))

function collectTestFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectTestFiles(full, out)
    } else if (/\.test\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

function main() {
  if (!existsSync(resultsPath)) {
    console.error(`zero-test-guard: results file not found: ${resultsPath}`)
    return 1
  }

  let results
  try {
    results = JSON.parse(readFileSync(resultsPath, 'utf8'))
  } catch (err) {
    console.error(`zero-test-guard: could not parse ${resultsPath}: ${err.message}`)
    return 1
  }

  const collected = new Map()
  for (const tr of results.testResults ?? []) {
    // testResults[].name is an absolute path; key by path relative to frontend/.
    const rel = tr.name.startsWith(frontendDir + sep)
      ? relative(frontendDir, tr.name)
      : tr.name
    collected.set(rel, tr.assertionResults?.length ?? 0)
  }

  const onDisk = collectTestFiles(join(frontendDir, 'src')).map((f) =>
    relative(frontendDir, f),
  )

  const failures = []
  for (const rel of onDisk) {
    if (!collected.has(rel)) {
      failures.push(`${rel}: not present in vitest results (file never ran)`)
    } else if (collected.get(rel) === 0) {
      failures.push(`${rel}: collected 0 tests (silent skip — check the suite environment)`)
    }
  }
  // A file in the results that is no longer on disk is stale output, not a
  // silent skip; report it but do not fail.
  for (const rel of collected.keys()) {
    if (!onDisk.includes(rel)) {
      console.warn(`zero-test-guard: warning: result for missing file ${rel} (stale output?)`)
    }
  }

  if (failures.length > 0) {
    console.error('zero-test-guard: silent test-skip hazard detected:')
    for (const f of failures) console.error(`  ${f}`)
    return 1
  }

  console.log(
    `zero-test-guard: all ${onDisk.length} test files on disk ran and collected >0 tests.`,
  )
  return 0
}

process.exit(main())