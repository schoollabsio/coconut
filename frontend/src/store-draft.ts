/**
 * store-draft — the Advanced-pane working draft of settings.yaml.
 *
 * The draft lives in the store (rather than local component state) so it
 * survives tab switches and the modal closing/reopening mid-edit. It is local
 * UI state — never part of a snapshot.
 */
import type { UIState } from './store-state'

/** The slice of UIStore the draft setter may touch. */
export interface DraftCtx {
  state: UIState
  set(patch: Partial<UIState>): void
}

/** Set the draft (or null to discard it). No-op when identical. */
export function setSettingsDraft(ctx: DraftCtx, text: string | null): void {
  if (ctx.state.settingsDraft === text) return
  ctx.set({ settingsDraft: text })
}
