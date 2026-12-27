/**
 * The update slice's rules (issue #103): the single `applyUpdateResult`
 * wholesale-replace helper, the `update.available` event handler, dismissal
 * persistence (localStorage, version-scoped), and the chip-visibility
 * predicate. The backend is authoritative for everything here — no
 * client-side availability computation, ever.
 */
import { Ev } from './protocol'
import type { UpdateCheckResult } from './protocol'
import type { UIState } from './store-state'

/** The slice of the store the update actions may touch (UIStore and the
 *  event-handler context both satisfy it structurally). */
export interface UpdateTarget {
  state: UIState
  set(patch: Partial<UIState>): void
}

export type UpdateEventHandler = (ctx: UpdateTarget, payload: unknown) => void

/**
 * Wholesale-replace the `update` slice. ONE helper, TWO callers — the
 * `update.available` event handler and every `update.check` response (the
 * bootstrap hook's fire-and-forget call and the settings panel's explicit
 * force-refresh) — so both paths converge on one idempotent replace. The
 * payload is kept verbatim: no re-derivation of `available`, no merging.
 */
export function applyUpdateResult(target: UpdateTarget, result: UpdateCheckResult): void {
  target.set({ update: result })
}

/** update.* event table (dispatched via EVENT_HANDLERS, so the standard
 *  seq-gap/dedupe pipeline in UIStore.applyEvent applies). */
export const UPDATE_EVENT_HANDLERS: Record<string, UpdateEventHandler> = {
  [Ev.UpdateAvailable]: (ctx, payload) => {
    applyUpdateResult(ctx, payload as UpdateCheckResult)
  },
}

// ---------------------------------------------------------------------------
// Local dismissal (version-scoped UI state — never backend truth)
// ---------------------------------------------------------------------------

const DISMISS_STORAGE_KEY = 'coconut.dismissedUpdate'

/** The dismissed release tag, restored across restarts. Null (or a throw)
 *  when nothing was dismissed or storage is unavailable. */
export function loadDismissedUpdateKey(): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(DISMISS_STORAGE_KEY)
  } catch {
    return null
  }
}

function saveDismissedUpdateKey(key: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(DISMISS_STORAGE_KEY, key)
  } catch {
    // Storage unavailable (private mode etc.) — the dismissal just won't
    // outlive this session; the in-memory key still works.
  }
}

/** Mark the current latestVersion dismissed: the chip (and card) go quiet for
 *  that tag. Version-scoped — NOT cleared by a workspace/session reset, and
 *  a strictly newer latestVersion re-shows the chip. */
export function dismissUpdate(target: UpdateTarget): void {
  const key = target.state.update.latestVersion
  if (!key) return
  target.set({ dismissedUpdateKey: key })
  saveDismissedUpdateKey(key)
}

// ---------------------------------------------------------------------------
// Chip visibility
// ---------------------------------------------------------------------------

/** True when `a` is strictly newer than `b`. Release tags are semver (the
 *  backend only reports strictly-greater ones); a leading "v" is tolerated.
 *  Dot-separated parts compare numerically; anything unparseable falls back
 *  to a plain string comparison. */
export function isNewerVersion(a: string, b: string): boolean {
  if (a === b) return false
  const pa = a.replace(/^v/, '').split('.')
  const pb = b.replace(/^v/, '').split('.')
  const parts = Math.max(pa.length, pb.length)
  for (let i = 0; i < parts; i++) {
    const na = Number(pa[i] ?? '0')
    const nb = Number(pb[i] ?? '0')
    if (Number.isNaN(na) || Number.isNaN(nb)) return a > b
    if (na !== nb) return na > nb
  }
  return false
}

/**
 * Whether the update badge shows: the backend says an update is available,
 * a latest tag is present, and it is not the tag the user dismissed (a
 * strictly newer tag than the dismissed one always re-shows).
 */
export function shouldShowUpdate(update: UpdateCheckResult, dismissedKey: string | null): boolean {
  if (!update.available || !update.latestVersion) return false
  if (!dismissedKey) return true
  return isNewerVersion(update.latestVersion, dismissedKey)
}