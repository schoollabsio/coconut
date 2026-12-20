// Refs #177: the class-styled chat rows (.assistant-text markdown prose,
// .user-bubble, .inline-code, approval-card .what) get their wrap treatment
// from index.css, not from Tailwind classes on the elements. happy-dom does
// not apply the app stylesheet (and cannot measure layout at all), so the
// honest assertion is on the stylesheet source itself: each rule declares
// overflow-wrap. The rendered-side class assertions live in
// chat-wrap.test.ts.
//
// This is a .mjs test on purpose: it reads node:fs, and frontend's
// tsconfig (include: ["src"], no allowJs / no @types/node) is browser-only —
// same split the repo already uses for scripts/*.test.mjs.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))
const css = readFileSync(path.resolve(here, '..', 'index.css'), 'utf-8')

/** Extract the declaration block of one rule by selector. */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`(^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`))
  if (!match) throw new Error(`selector not found in index.css: ${selector}`)
  return match[2]
}

describe('index.css wrap rules (#177)', () => {
  it('wraps assistant markdown prose (inherited by p/li/blockquote/headings/table prose)', () => {
    expect(rule('.assistant-text')).toContain('overflow-wrap: anywhere')
    // The existing inline-code wrap inside .assistant-text is preserved.
    expect(rule('.assistant-text code')).toContain('overflow-wrap: anywhere')
  })

  it('wraps long tokens inside the user bubble (alongside pre-wrap)', () => {
    expect(rule('.user-bubble')).toContain('overflow-wrap: anywhere')
    expect(rule('.user-bubble')).toContain('white-space: pre-wrap')
  })

  it('wraps markdown-rendered inline code without depending on .assistant-text ancestry', () => {
    expect(rule('.inline-code')).toContain('overflow-wrap: anywhere')
  })

  it('wraps the approval-card what line', () => {
    expect(rule('.approval .what')).toContain('overflow-wrap: anywhere')
  })
})