/**
 * storeCompaction — the context-compaction slice of UIState.
 *
 * Compaction lifecycle is driven by the backend's compaction.changed event and
 * is purely client-side display state (never part of a snapshot). The rules
 * live here as free functions over a minimal ctx — UIStore owns the state, this
 * module owns the behavior — keeping store.ts under its line budget and the
 * rules unit-testable in isolation.
 */
import type { ContentDoc } from './protocol'
import type { UIState } from './store-state'

/** The slice of UIStore the compaction actions may touch. */
export interface CompactionCtx {
  state: UIState
  set(patch: Partial<UIState>): void
}

/** Open the content modal and show the compaction summary (compaction UX).
 *  Triggered by clicking the "Compacted" rail label. Pinning the summary doc
 *  makes it win over any tool-call focus; the modal's ✕ is the way out. */
export function openContentPanel(ctx: CompactionCtx, summary?: string): void {
  if (summary) {
    const doc: ContentDoc = {
      path: 'compacted-summary',
      content: summary,
      format: 'markdown',
      updatedAt: Date.now(),
    }
    ctx.set({ content: doc, contentPinned: true, focusedToolCallId: null })
  }
  ctx.set({ contentModalOpen: true })
}
