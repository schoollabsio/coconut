/**
 * Backend event → store-state dispatch (docs/plans/PLAN.md §8).
 *
 * `UIStore.applyEvent` keeps sequencing (drop duplicates, resync on a seq gap)
 * and delegates the domain mutation here, grouped by domain so each table stays
 * small instead of one giant switch. Handlers receive an `EventCtx` — the slice
 * of the store they actually touch — and stay pure with respect to the rest.
 */
import type { AuthLoginStartPayload, UpdateCheckResult } from './protocol'
import type { Notification, UIState } from './store-state'
import { AGENT_EVENT_HANDLERS, APPROVAL_EVENT_HANDLERS } from './store-agent-events'
import { AUTH_EVENT_HANDLERS } from './store-auth-events'
import { CONTENT_EVENT_HANDLERS, SESSION_EVENT_HANDLERS } from './store-content-events'
import { UPDATE_EVENT_HANDLERS } from './store-update'

/** The slice of UIStore an event handler may use. UIStore satisfies it
 *  structurally (`implements EventCtx`) and passes itself as `this`. */
export interface EventCtx {
  state: UIState
  /** Patch top-level state (notifies listeners). */
  set(patch: Partial<UIState>): void
  /** Patch the agent slice (notifies listeners). */
  setAgent(patch: Partial<UIState['agent']>): void
  pushNotification(level: Notification['level'], message: string): void
  beginAuthLogin(payload: AuthLoginStartPayload & { loginId: string }): void
  /** Re-derive the auto-approve clocks from the new pending set: arm what is
   *  new, keep what is running, drop what is resolved. No-op while off. */
  syncClocks(): void
  /** Wholesale-replace the update slice (issue #103). The single apply helper
   *  shared by the update.available event handler and the bootstrap hook's
   *  update.check response — the backend is authoritative; nothing is
   *  re-derived client-side. */
  applyUpdateResult(result: UpdateCheckResult): void
  /** Ids finalized by `agent.message.appended`; guards late stream flushes. */
  finalized: Set<string>
  /** Ask the bootstrapper for a fresh snapshot (history rebuilt behind us). */
  resync: (() => void) | null
}

export type EventHandler = (ctx: EventCtx, payload: unknown) => void

/** Event name → handler. Names missing here carry no client-side state. */
export const EVENT_HANDLERS: Record<string, EventHandler> = {
  ...AGENT_EVENT_HANDLERS,
  ...APPROVAL_EVENT_HANDLERS,
  ...CONTENT_EVENT_HANDLERS,
  ...SESSION_EVENT_HANDLERS,
  ...AUTH_EVENT_HANDLERS,
  ...UPDATE_EVENT_HANDLERS,
}
