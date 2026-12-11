/**
 * The rules for the context-compaction slice, exercised without a store: a fake
 * context over the real initialState. This is purely client-side display state
 * (compaction UX, issue #32) — the summarization itself lives in the sidecar.
 */
import { describe, expect, it } from 'vitest'
import { openContentPanel, type CompactionCtx } from './store-compaction'
import { initialState } from './store-state'

function makeCtx(state = { ...initialState }): CompactionCtx {
  return {
    state,
    set: (patch) => {
      state = { ...state, ...patch }
    },
  }
}

describe('openContentPanel', () => {
  it('pins the compaction summary and opens the panel', () => {
    const ctx = makeCtx()
    openContentPanel(ctx, 'Summarized 40 turns into 3.')

    expect(ctx.state.content).toMatchObject({
      path: 'compacted-summary',
      content: 'Summarized 40 turns into 3.',
      format: 'markdown',
    })
    expect(ctx.state.content?.updatedAt).toBeGreaterThan(0)
    expect(ctx.state.contentPinned).toBe(true)
    expect(ctx.state.contentModalOpen).toBe(true)
  })

  it('clears a tool-call focus so the summary is not shadowed', () => {
    const ctx = makeCtx({ ...initialState, focusedToolCallId: 'tc-1' })
    openContentPanel(ctx, 'summary')
    expect(ctx.state.focusedToolCallId).toBeNull()
  })

  it('still opens the modal when the backend sent no summary', () => {
    const ctx = makeCtx({ ...initialState, content: { path: 'prev.md', content: '# P', updatedAt: 1 } })
    openContentPanel(ctx)
    expect(ctx.state.contentModalOpen).toBe(true)
    // No summary: the prior content is left as-is (nothing is pinned by us).
    expect(ctx.state.content?.path).toBe('prev.md')
    expect(ctx.state.contentPinned).toBe(false)
  })
})
