//
// Regression tests for scripts/zero-test-guard.mjs (issue #119).
//
// Covers the review findings on PR #132:
//   1. Results-file mode must derive suite failure from the loaded report
//      (success=false / numFailedTests / numFailedTestSuites / failed
//      assertion results) and exit 1 — not just self-run mode.
//   2. Discovery must include JS test files (.test.js/.jsx/.mjs) and skip
//      hidden directories and node_modules — the #126 guard contract.
//   3. Discovery must match vitest's (pinned) include pattern:
//      *.test.* AND *.spec.* anywhere under frontend/ (not just src/).
//   4. The results argument must be resolved against frontend/ (not the
//      caller's cwd), like the default resultsPath.
//
// Subprocess tests run the CLI exactly as CI does (results-file mode only —
// self-run mode spawns vitest, which must never run from inside the test
// suite). Everything else exercises the exported pure helpers.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  findTestFiles,
  resolveResultsPath,
  getSuiteFailure,
  collectedByFile,
  analyzeReport,
} from './zero-test-guard.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const frontendDir = resolve(here, '..')
const guardPath = join(here, 'zero-test-guard.mjs')

// Every test file discovered under frontend/ (src + scripts), as absolute paths.
function onDiskFiles() {
  return findTestFiles(frontendDir)
}

// A synthetic, passing vitest JSON report covering `files` (one assertion
// each). `extra` adds extra entries (e.g. a stale file); `override` flips
// top-level flags. Name paths are absolute, like the real vitest reporter.
function syntheticReport(files, { skip = () => false, extra = [], override = {} } = {}) {
  return {
    success: true,
    numTotalTests: files.length,
    numPassedTests: files.length,
    numFailedTests: 0,
    numFailedTestSuites: 0,
    testResults: files
      .filter((f) => !skip(f))
      .map((f) => ({
        name: f,
        status: 'passed',
        assertionResults: [{ status: 'passed', fullName: 'ok' }],
      }))
      .concat(extra),
    ...override,
  }
}

function runGuard(report) {
  const dir = mkdtempSync(join(tmpdir(), 'guard-cli-'))
  const file = join(dir, 'report.json')
  try {
    writeFileSync(file, JSON.stringify(report))
    return spawnSync('node', [guardPath, file], { cwd: frontendDir, encoding: 'utf8' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('zero-test-guard discovery (issue #119 / PR #126 parity + vitest include)', () => {
  it('discovers .test.*/.spec.* files (ts/tsx/js/jsx/mjs/cjs/mts/cts), incl. nested dirs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-discover-'))
    try {
      mkdirSync(join(dir, 'nested', 'deep'), { recursive: true })
      const files = ['a.test.ts', 'b.test.tsx', 'c.test.js', 'd.test.jsx', 'e.test.mjs', 'f.test.cts', 'g.test.cjs']
      for (const f of files) writeFileSync(join(dir, f), '// fixture')
      writeFileSync(join(dir, 'nested', 'deep', 'nested.test.js'), '// fixture')
      // *.spec.* is discovered too (vitest's pinned include pattern).
      writeFileSync(join(dir, 'h.spec.ts'), '// fixture')
      writeFileSync(join(dir, 'i.spec.mjs'), '// fixture')
      // Non-test/spec files are ignored.
      writeFileSync(join(dir, 'not-a-test.js'), '// ignored')
      writeFileSync(join(dir, 'f.spec.d.ts'), '// ignored — type-only')

      const found = findTestFiles(dir).map((f) => relative(dir, f)).sort()
      expect(found).toEqual(
        [
          'a.test.ts',
          'b.test.tsx',
          'c.test.js',
          'd.test.jsx',
          'e.test.mjs',
          'f.test.cts',
          'g.test.cjs',
          'h.spec.ts',
          'i.spec.mjs',
          join('nested', 'deep', 'nested.test.js'),
        ].sort(),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('skips node_modules and hidden directories at every depth', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-skip-'))
    try {
      mkdirSync(join(dir, '.hidden', 'sub'), { recursive: true })
      mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })
      mkdirSync(join(dir, 'real'), { recursive: true })
      writeFileSync(join(dir, '.hidden', 'sub', 'x.test.mjs'), '// hidden — ignored')
      writeFileSync(join(dir, 'node_modules', 'pkg', 'y.test.mjs'), '// ignored')
      writeFileSync(join(dir, 'real', 'z.test.ts'), '// tracked')

      const found = findTestFiles(dir).map((f) => relative(dir, f))
      expect(found).toEqual([join('real', 'z.test.ts')])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('flags a JS test file that is missing from the report as missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-js-missing-'))
    try {
      mkdirSync(join(dir, 'src'))
      const jsFile = join(dir, 'src', 'foo.test.js')
      writeFileSync(jsFile, '// fixture')
      const report = {
        success: true,
        numFailedTests: 0,
        testResults: [], // foo.test.js never ran
      }
      const { missing, zero } = analyzeReport(report, findTestFiles(join(dir, 'src')), dir)
      expect(missing).toEqual(['src/foo.test.js'])
      expect(zero).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('zero-test-guard results-arg resolution (results-file path anchoring)', () => {
  it('resolves a relative arg against frontendDir, not the caller cwd', () => {
    expect(resolveResultsPath('vitest-results.json', frontendDir)).toBe(
      join(frontendDir, 'vitest-results.json'),
    )
  })

  it('honors an absolute arg as-is', () => {
    const abs = join(tmpdir(), 'guard-abs.json')
    expect(resolveResultsPath(abs, frontendDir)).toBe(abs)
  })

  it('defaults to the frontendDir-relative vitest-results.json', () => {
    expect(resolveResultsPath(null, frontendDir)).toBe(join(frontendDir, 'vitest-results.json'))
  })
})

describe('zero-test-guard suite-failure detection (results-file mode)', () => {
  it('returns a reason for success=false (even with 0 failed tests)', () => {
    expect(getSuiteFailure({ success: false })).toMatch(/success=false/)
  })

  it('returns a reason for numFailedTests > 0 even when success is true', () => {
    expect(getSuiteFailure({ success: true, numFailedTests: 2 })).toMatch(/2 failed test/)
  })

  it('returns a reason for failed test suites', () => {
    expect(getSuiteFailure({ success: true, numFailedTestSuites: 1 })).toMatch(/failed test suite/)
  })

  it('returns a reason for failed assertion results even when success is true', () => {
    const report = {
      success: true,
      testResults: [{ assertionResults: [{ status: 'passed' }, { status: 'failed' }] }],
    }
    expect(getSuiteFailure(report)).toMatch(/failed assertion/)
  })

  it('returns null for a clean, passing report', () => {
    const report = {
      success: true,
      numFailedTests: 0,
      numFailedTestSuites: 0,
      testResults: [{ assertionResults: [{ status: 'passed' }] }],
    }
    expect(getSuiteFailure(report)).toBeNull()
  })
})

describe('zero-test-guard cross-check', () => {
  it('flags missing, zero-collected, and stale files correctly', () => {
    const files = [join(frontendDir, 'src', 'a.test.ts'), join(frontendDir, 'src', 'b.test.ts')]
    const report = {
      success: true,
      testResults: [
        { name: join(frontendDir, 'src', 'b.test.ts'), assertionResults: [] },
        { name: join(frontendDir, 'src', 'stale.test.ts'), assertionResults: [{ status: 'passed' }] },
      ],
    }
    const { missing, zero, stale } = analyzeReport(report, files, frontendDir)
    expect(missing).toEqual(['src/a.test.ts'])
    expect(zero).toEqual(['src/b.test.ts'])
    expect(stale).toEqual(['src/stale.test.ts'])
  })

  it('warns on report entries for files no longer on disk (any frontend/ location)', () => {
    const files = [join(frontendDir, 'src', 'a.test.ts')]
    const report = {
      success: true,
      testResults: [
        { name: join(frontendDir, 'src', 'a.test.ts'), assertionResults: [{ status: 'passed' }] },
        // a scripts/ fixture that vanished between runs is stale too, not out of scope
        { name: join(frontendDir, 'scripts', 'gone.test.mjs'), assertionResults: [{ status: 'passed' }] },
      ],
    }
    const { missing, stale } = analyzeReport(report, files, frontendDir)
    expect(missing).toEqual([])
    expect(stale).toEqual(['scripts/gone.test.mjs'])
  })

  it('collects assertions per file, tolerating cwd-relative names', () => {
    const report = {
      testResults: [
        { name: 'src/x.test.ts', assertionResults: [{ status: 'passed' }, { status: 'passed' }] },
        { name: join(frontendDir, 'src', 'x.test.ts'), assertionResults: [{ status: 'passed' }] },
      ],
    }
    const collected = collectedByFile(report, frontendDir)
    expect(collected.get('src/x.test.ts')).toBe(3)
  })
})

describe('zero-test-guard CLI (results-file mode)', () => {
  it('exits 1 with a suite-failure reason for a report with success:false', () => {
    const report = syntheticReport(onDiskFiles(), {
      override: { success: false, numFailedTests: 1, numPassedTests: 329 },
    })
    const res = runGuard(report)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('the vitest suite itself failed')
  })

  it('exits 1 for a report with a nonzero numFailedTests even when success is true', () => {
    const report = syntheticReport(onDiskFiles(), { override: { numFailedTests: 1, numPassedTests: 329 } })
    const res = runGuard(report)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('the vitest suite itself failed')
  })

  it('exits 0 and reports OK for a passing report', () => {
    const report = syntheticReport(onDiskFiles())
    const res = runGuard(report)
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('all')
    expect(res.stdout).toContain('OK — all')
  })

  it('exits 1 and names the file missing from the report', () => {
    const report = syntheticReport(onDiskFiles(), {
      skip: (f) => f.endsWith('protocol.test.ts'),
    })
    const res = runGuard(report)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('protocol.test.ts')
    expect(res.stderr).toContain('MISSING')
  })

  it('exits 1 for a file whose report entry collected 0 assertions', () => {
    const report = syntheticReport(onDiskFiles(), {
      override: {},
      extra: [],
    })
    // Zero out one file's assertion list.
    report.testResults = report.testResults.map((tr) =>
      tr.name.endsWith('protocol.test.ts') ? { ...tr, assertionResults: [] } : tr,
    )
    const res = runGuard(report)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('protocol.test.ts')
    expect(res.stderr).toContain('0 tests collected')
  })

  it('warns but exits 0 for a stale result entry', () => {
    const report = syntheticReport(onDiskFiles(), {
      extra: [
        {
          name: join(frontendDir, 'src', 'gone.test.js'),
          status: 'passed',
          assertionResults: [{ status: 'passed' }],
        },
      ],
    })
    const res = runGuard(report)
    expect(res.status).toBe(0)
    expect(res.stderr).toContain('stale output')
    expect(res.stderr).toContain('gone.test.js')
  })

  it('exits 2 when the report has no testResults array', () => {
    const report = { success: true, numFailedTests: 0 } // not a vitest JSON report
    const res = runGuard(report)
    expect(res.status).toBe(2)
  })

  it('exits 2 when the results file does not exist', () => {
    const res = spawnSync('node', [guardPath, join(here, '.does-not-exist.json')], {
      cwd: frontendDir,
      encoding: 'utf8',
    })
    expect(res.status).toBe(2)
  })
})
