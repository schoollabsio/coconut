// @vitest-environment happy-dom
//
// chat-wrap.test.tsx — guards the #177 fix: long unbroken tokens (paths,
// slugs, deep directory chains) must wrap instead of overflowing the chat
// column horizontally. happy-dom cannot measure layout, so the honest
// equivalent is asserting the wrap rules where they live:
//   - Tailwind arbitrary-property classes on the rendered elements
//     (`[overflow-wrap:anywhere]`), and
//   - the `overflow-wrap: anywhere` declarations inside src/index.css for
//     the class-based rows (.user-bubble, .assistant-text, .inline-code,
//     .approval .what).
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolCall } from '../protocol'
import { Markdown } from './markdown'
import { FadingTail } from './streaming-text'
import UserRow from './chat/user-row'
import ThinkingParagraphRow from './chat/thinking-paragraph-row'
import GroupRow from './chat/group-row'
import { ToolCallView } from './content/tool-call-view'

vi.mock('@wailsio/runtime', () => ({
  Browser: { OpenURL: vi.fn() },
  Events: { On: vi.fn() },
  Call: { ByID: vi.fn() },
}))

const LONG_PATH = 'src/components/chat/deep/nested/directories/a/very/long/path/to/some-file.tsx'

/** Extract a rule's declaration block from index.css for a given selector. */
function cssRule(selector: string): string {
  // Vitest runs with the frontend root as cwd (happy-dom rewrites
  // import.meta.url to a non-file: URL, so resolve from cwd instead).
  const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp(`(?:^|[}\\n])\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css)
  if (!m) throw new Error(`selector not found in index.css: ${selector}`)
  return m[1]
}

describe('#177: long tokens wrap instead of overflowing horizontally', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    root.unmount()
    container.remove()
  })

  it('assistant markdown container carries the wrap rule', () => {
    act(() => {
      root.render(createElement(Markdown, { text: `See \`${LONG_PATH}\` for details.` }))
    })
    const markdownRoot = container.querySelector('div.select-text')
    expect(markdownRoot).not.toBeNull()
    expect(markdownRoot!.className).toContain('[overflow-wrap:anywhere]')
  })

  it('user bubble rows carry the wrap rule via .user-bubble in index.css', () => {
    act(() => {
      root.render(
        createElement(UserRow, {
          message: { id: 'u1', seq: 1, role: 'user', text: LONG_PATH },
          sticky: false,
        }),
      )
    })
    const bubble = container.querySelector('.user-bubble')
    expect(bubble).not.toBeNull()
    expect(bubble!.textContent).toBe(LONG_PATH)
    // The rule lives on the class (index.css), next to white-space: pre-wrap.
    const rule = cssRule('.user-bubble')
    expect(rule).toContain('overflow-wrap: anywhere')
    expect(rule).toContain('white-space: pre-wrap')
  })

  it('.assistant-text, .inline-code and .approval .what declare overflow-wrap in index.css', () => {
    for (const selector of ['.assistant-text', '.inline-code', '.approval .what']) {
      expect(cssRule(selector), selector).toContain('overflow-wrap: anywhere')
    }
  })

  it('thinking paragraph span carries the wrap rule', () => {
    act(() => {
      root.render(
        createElement(ThinkingParagraphRow, { railKey: 'r1', paragraph: LONG_PATH, isLive: false }),
      )
    })
    const span = container.querySelector('span.whitespace-pre-wrap')
    expect(span).not.toBeNull()
    expect(span!.className).toContain('[overflow-wrap:anywhere]')
  })

  it('streamed tail (FadingTail) carries the wrap rule', () => {
    act(() => {
      root.render(createElement(FadingTail, { text: LONG_PATH, className: 'text-mute' }))
    })
    const tail = container.querySelector('span.whitespace-pre-wrap')
    expect(tail).not.toBeNull()
    expect(tail!.className).toContain('[overflow-wrap:anywhere]')
  })

  it('group-row label wraps (min-w-0 + overflow-wrap:anywhere)', () => {
    act(() => {
      root.render(
        createElement(GroupRow, {
          railKey: 'r1',
          expanded: false,
          group: {
            key: 'g1',
            label: LONG_PATH,
            grouper: 'path',
            toolCalls: [
              { id: 'c1', seq: 1, tool: 'read', label: 'Read', status: 'done' as const },
            ],
          },
        }),
      )
    })
    const label = [...container.querySelectorAll('span')].find((s) => s.textContent === LONG_PATH)
    expect(label).toBeDefined()
    expect(label!.className).toContain('[overflow-wrap:anywhere]')
    expect(label!.className).toContain('min-w-0')
  })

  it('tool-call view wraps call.label and call.path', () => {
    const call: ToolCall = {
      id: 'c1', seq: 1, tool: 'read', label: LONG_PATH, path: LONG_PATH, status: 'done',
    }
    act(() => {
      root.render(createElement(ToolCallView, { call }))
    })
    const heading = container.querySelector('h2')
    const path = container.querySelector('div.font-mono')
    expect(heading).not.toBeNull()
    expect(path).not.toBeNull()
    expect(heading!.className).toContain('[overflow-wrap:anywhere]')
    expect(path!.className).toContain('[overflow-wrap:anywhere]')
  })
})