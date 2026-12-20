/**
 * Update-slice module (issue #103): the `update.available` event table and
 * the version-scoped chip-dismissal persistence.
 *
 * The slice itself is backend truth — it is only ever wholesale-replaced
 * (snapshot patch, update.available event, or the bootstrap hook's
 * update.check response), all converging on UIStore.applyUpdateResult. What
 * lives HERE is client-side: the event dispatch and the dismissed-version
 * key, which is local UI state persisted to localStorage (it survives
 * restarts and workspace/session resets; a strictly newer latestVersion —
 * any different key — re-shows the chip).
 */
import { Ev, type UpdateCheckResult } from './protocol'
import type { EventHandler } from './store-events'
import type { UIState } from './store-state'

/** localStorage key for the dismissed chip version (version-scoped
 *  dismissal, issue #103). */
export const DISMISSED_UPDATE_STORAGE_KEY = 'coconut.dismissed-update-version'

/** update.available event → wholesale replace of the update slice via the
 *  shared applyUpdateResult helper (the same one the bootstrap hook's
 *  update.check response uses — one idempotent path, backend authoritative).
 *  A cache-served check never emits this event, so every arrival here is a
 *  genuinely fresh verdict. */
export const UPDATE_EVENT_HANDLERS: Record<string, EventHandler> = {
  [Ev.UpdateAvailable]: (ctx, payload) => {
    const result = payload as UpdateCheckResult | undefined
    if (!result || typeof result.available !== 'boolean') return
    ctx.applyUpdateResult(result)
  },
}

/** The store surface the update actions need (UIStore satisfies it). */
export interface UpdateStoreTarget {
  state: UIState
  set(patch: Partial<UIState>): void
}

/** The single wholesale-replace helper (issue #103), shared by the
 *  update.available event handler and the bootstrap hook's update.check
 *  response: one idempotent path, backend authoritative. Availability is
 *  never computed or re-derived client-side. */
export function applyUpdateResult(target: UpdateStoreTarget, result: UpdateCheckResult): void {
  target.set({ update: { ...result } })
}

/** Mark the current latestVersion dismissed (local UI state, version-scoped,
 *  localStorage-backed): the chip goes quiet until a strictly newer
 *  latestVersion lands (any different key re-shows it). Deliberately NOT
 *  cleared by a workspace/session reset. */
export function dismissUpdate(target: UpdateStoreTarget): void {
  const key = target.state.update.latestVersion
  if (!key) return
  target.set({ dismissedUpdateKey: key })
  persistDismissedUpdateKey(key)
}

/** Read the dismissed chip version. Guarded for non-DOM contexts (node
 *  unit tests, SSR) where localStorage does not exist. */
export function loadDismissedUpdateKey(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage.getItem(DISMISSED_UPDATE_STORAGE_KEY)
  } catch {
    return null
  }
}

/** Persist the dismissed chip version (null clears it). Best-effort: a
 *  storage failure only costs the dismissal across restarts. */
export function persistDismissedUpdateKey(key: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (key === null) localStorage.removeItem(DISMISSED_UPDATE_STORAGE_KEY)
    else localStorage.setItem(DISMISSED_UPDATE_STORAGE_KEY, key)
  } catch {
    /* best-effort persistence */
  }
}