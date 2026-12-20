// @vitest-environment happy-dom
// Refs #177: long unbroken tokens (paths, URLs) must wrap instead of
// forcing the chat scroller into a horizontal scrollbar.
//
// happy-dom cannot measure layout, so the honest equivalent of "no
// horizontal overflow" is asserting the wrap rules themselves: the
// Tailwind `break-anywhere` (overflow-wrap: anywhere) classes on the
// rendered rows here, and the overflow-wrap declarations in index.css for
// the class-styled rows in chat-wrap-css.test.mjs.

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ToolCall } from '../protocol'
import type { ToolCallGroup } from '../tool-grouping'
import ThinkingParagraphRow from './chat/thinking-paragraph-row'
import UserRow from './chat/user-row'
import GroupRow from './chat/group-row'
import { FadingTail } from './streaming-text'
import { ToolCallView } from './content/tool-call-view'
describe('wrap classes on rendered rows', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    root.unmount()
    container.remove()
  })

  async function render(el: Parameters<typeof root.render>[0]) {
    await act(async () => root.render(el))
  }

  it('thinking paragraph rows carry break-anywhere alongside whitespace-pre-wrap', async () => {
    await render(createElement(ThinkingParagraphRow, {
      railKey: 'k', paragraph: 'a'.repeat(50), isLive: false,
    }))
    const span = container.querySelector('span.whitespace-pre-wrap')
    expect(span).not.toBeNull()
    expect(span?.className).toContain('break-anywhere')
  })

  it('the streamed tail (FadingTail) carries break-anywhere alongside whitespace-pre-wrap', async () => {
    await render(createElement(FadingTail, { text: 'tail' }))
    const span = container.querySelector('span.whitespace-pre-wrap')
    expect(span).not.toBeNull()
    expect(span?.className).toContain('break-anywhere')
  })

  it('group-row labels wrap instead of overflowing (no min-width:auto blowout)', async () => {
    const call: ToolCall = { id: 'c1', tool: 'read', label: 'read', status: 'done' }
    const group: ToolCallGroup = { key: 'g1', label: 'x'.repeat(60), toolCalls: [call], grouper: null }
    await render(createElement(GroupRow, { railKey: 'k', group, expanded: false }))
    const label = container.querySelector('span.break-anywhere')
    expect(label).not.toBeNull()
    expect(label?.textContent).toBe(group.label)
  })

  it('user bubbles render the .user-bubble class the CSS wrap rule targets', async () => {
    await render(createElement(UserRow, {
      message: { id: 'u1', seq: 1, role: 'user', text: '/very/long/path' },
      sticky: false,
    }))
    const bubble = container.querySelector('.user-bubble')
    expect(bubble).not.toBeNull()
    // The wrap treatment itself lives on .user-bubble in index.css
    // (asserted in chat-wrap-css.test.mjs); here we only pin that the row
    // renders the class the rule targets.
    expect(bubble?.textContent).toBe('/very/long/path')
  })

  it('tool-call view wraps call.label and call.path', async () => {
    const call: ToolCall = {
      id: 'c1', tool: 'read', label: 'x'.repeat(60),
      path: '/a/'.repeat(30), status: 'done',
    }
    await render(createElement(ToolCallView, { call }))
    const heading = container.querySelector('h2')
    expect(heading?.className).toContain('break-anywhere')
    const pathEl = container.querySelector('h2 + div')
    expect(pathEl?.className).toContain('break-anywhere')
  })
})