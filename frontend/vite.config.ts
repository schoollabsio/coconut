import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Wails v3 dev server contract: the host proxies non-/wails/* requests to
// this URL, so the Vite dev server must bind 127.0.0.1:9245 (or the
// WAILS_VITE_PORT override).
const vitePort = Number(process.env.WAILS_VITE_PORT) || 9245

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: vitePort,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  test: {
    // Pin vitest's test discovery explicitly: any *.test.* / *.spec.* file
    // under frontend/ (excluding node_modules and hidden directories), matching
    // vitest's default include pattern and exactly what the zero-test guard
    // (scripts/zero-test-guard.mjs) enumerates. Pinning it here means a
    // vitest default-pattern change can never silently widen/narrow the run
    // away from the guard (and the coverage denominator) without a deliberate
    // config edit.
    include: ['**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    // Coverage is measured project-wide across the whole frontend test suite
    // (not just the files touched by a commit). The denominator is frontend
    // SOURCE files only: test files and barrel/index (re-export) files are
    // excluded, so a commit's coverage floor is about app code, not its own
    // tests. Line/branch/function coverage are all reported by the v8
    // provider; the ratchet floor is enforced by .githooks/pre-commit against
    // the persisted coverage-baseline.json — thresholds are intentionally NOT
    // set here so a single metric cannot veto the run before the hook compares.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      exclude: [
        'src/**/*.d.ts',
        // test files: not part of the source denominator
        'src/**/*.test.ts',
        'src/**/*.test.tsx',
        'src/**/*.spec.ts',
        'src/**/*.spec.tsx',
        // barrel / index files (only re-export): excluded per issue #54
        'src/**/index.ts',
        'src/**/index.tsx',
        'src/**/*.cjs',
        'src/**/*.mjs',
        'node_modules/**',
        'vite.config.ts',
      ],
      reporter: ['json-summary'],
      reportsDirectory: './coverage',
    },
  },
})
