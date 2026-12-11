import { describe, expect, it } from 'vitest'
import { resolvePanelView } from './panel-view'
import type { ContentDoc, ToolCall } from './protocol'
import type { DiffPin } from './store-state'

const doc: ContentDoc = { path: 'a.md', content: '# A', updatedAt: 1 }
const call: ToolCall = { id: 'tc-1', tool: 'run', label: 'Run make x', status: 'running' }
const diffPin: DiffPin = { title: 'Edit cli.ts', path: 'src/cli.ts', diff: '@@ mock' }

function state(over: Partial<Parameters<typeof resolvePanelView>[0]> = {}) {
  return {
    focusedToolCallId: null,
    diffPin: null,
    contentPinned: false,
    content: null,
    toolCalls: [] as ToolCall[],
    ...over,
  }
}

describe('resolvePanelView', () => {
  it('is empty with nothing to show', () => {
    expect(resolvePanelView(state()).kind).toBe('empty')
  })

  it('shows the latest content when nothing competes', () => {
    const v = resolvePanelView(state({ content: doc }))
    expect(v).toEqual({ kind: 'content', doc })
  })

  it('pinned content wins over the unpinned latest', () => {
    const v = resolvePanelView(state({ content: doc, contentPinned: true, toolCalls: [] }))
    expect(v).toEqual({ kind: 'content', doc })
  })

  it('a diff pin beats content and the unpinned latest', () => {
    const v = resolvePanelView(state({ content: doc, diffPin }))
    expect(v).toEqual({ kind: 'diff', pin: diffPin })

    const pinned = resolvePanelView(state({ content: doc, contentPinned: true, diffPin }))
    expect(pinned.kind).toBe('diff')
  })

  it('a focused tool call beats the diff pin and content', () => {
    const v = resolvePanelView(state({ content: doc, diffPin, toolCalls: [call], focusedToolCallId: 'tc-1' }))
    expect(v).toEqual({ kind: 'tool', call })
  })

  it('ignores dangling focus ids', () => {
    const v = resolvePanelView(state({ content: doc, focusedToolCallId: 'gone' }))
    expect(v).toEqual({ kind: 'content', doc })
  })
})
