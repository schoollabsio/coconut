//
// Regression tests for scripts/coverage-ratchet.mjs (PR #126 review).
//
// Contract under test — CI must never re-seed the coverage baseline:
//   1. `--enforce-only` (alias `--no-seed`) with a MISSING baseline must exit
//      non-zero and must NOT write coverage-baseline.json. This is checked
//      before the test suite runs, so it fails fast (issue: a PR could delete
//      the baseline and CI would quietly mint a new floor at the current,
//      possibly reduced, coverage).
//   2. Seeding mode may still record a floor, but ONLY when a coverage
//      summary exists — never as a silent skip (vitest unavailable => exit 0
//      with a loud warning, no baseline written).
//   3. parseArgs accepts the flags and rejects anything else.
//
// The subprocess tests run the CLI from a temp copy of the repo layout
// (<tmp>/frontend/scripts/coverage-ratchet.mjs) so the REAL repo-root
// coverage-baseline.json is never touched — it must never be deleted or
// re-seeded by these tests.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from './coverage-ratchet.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ratchetPath = join(here, 'coverage-ratchet.mjs')

// Build a throwaway <tmp>/frontend/scripts/ tree containing only the ratchet
// script (no node_modules => vitest is unavailable => no suite can run).
function tempFrontend() {
  const root = mkdtempSync(join(tmpdir(), 'coverage-ratchet-'))
  const frontendDir = join(root, 'frontend')
  const scriptsDir = join(frontendDir, 'scripts')
  mkdirSync(scriptsDir, { recursive: true })
  copyFileSync(ratchetPath, join(scriptsDir, 'coverage-ratchet.mjs'))
  return { root, frontendDir, scriptsDir }
}

// Invoke exactly like CI does: from frontend/ as `node scripts/coverage-ratchet.mjs`.
function runRatchet(frontendDir, args) {
  return spawnSync('node', [join('scripts', 'coverage-ratchet.mjs'), ...args], {
    cwd: frontendDir,
    encoding: 'utf8',
  })
}

describe('parseArgs', () => {
  it('defaults to seeding mode', () => {
    expect(parseArgs([])).toEqual({ enforceOnly: false })
  })

  it('accepts --enforce-only and --no-seed', () => {
    expect(parseArgs(['--enforce-only'])).toEqual({ enforceOnly: true })
    expect(parseArgs(['--no-seed'])).toEqual({ enforceOnly: true })
  })

  it('rejects unknown arguments', () => {
    expect(() => parseArgs(['--seed'])).toThrow(/unknown argument/)
  })
})

describe('enforce-only mode (CI contract)', () => {
  it('fails non-zero and does NOT write a baseline when the baseline is missing', () => {
    const { root, frontendDir } = tempFrontend()
    try {
      const baselinePath = join(root, 'coverage-baseline.json')
      expect(existsSync(baselinePath)).toBe(false)

      const res = runRatchet(frontendDir, ['--enforce-only'])
      expect(res.status).not.toBe(0)
      expect(res.stderr).toMatch(/enforce-only/i)
      expect(res.stderr).toMatch(/baseline/i)
      // The whole point: no re-seed.
      expect(existsSync(baselinePath)).toBe(false)
      // Fails fast, before the suite: no coverage run should have happened.
      expect(res.stdout + res.stderr).not.toMatch(/vitest/i)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('same guarantee via the --no-seed alias', () => {
    const { root, frontendDir } = tempFrontend()
    try {
      const res = runRatchet(frontendDir, ['--no-seed'])
      expect(res.status).not.toBe(0)
      expect(existsSync(join(root, 'coverage-baseline.json'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('with a baseline present, proceeds (and never writes over it when vitest is unavailable)', () => {
    const { root, frontendDir } = tempFrontend()
    try {
      const baselinePath = join(root, 'coverage-baseline.json')
      const original = {
        description: 'test fixture floor',
        lines: 42.62,
        branches: 31,
        functions: 35.21,
      }
      const originalText = JSON.stringify(original, null, 2) + '\n'
      writeFileSync(baselinePath, originalText)

      const res = runRatchet(frontendDir, ['--enforce-only'])
      // vitest is unavailable in the temp tree: the pre-existing behavior is
      // a loud skip with exit 0 — but crucially the baseline is untouched.
      expect(res.stderr).toMatch(/vitest is not available/i)
      expect(readFileSync(baselinePath, 'utf8')).toBe(originalText)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('seeding mode', () => {
  it('never writes a baseline when the suite cannot run (no silent seed)', () => {
    const { root, frontendDir } = tempFrontend()
    try {
      const res = runRatchet(frontendDir, [])
      // vitest unavailable => skip-with-warning path, exit 0, no baseline.
      expect(res.stderr).toMatch(/vitest is not available/i)
      expect(existsSync(join(root, 'coverage-baseline.json'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
