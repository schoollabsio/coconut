/**
 * Backend event → store-state dispatch (docs/plans/PLAN.md §8).
 *
 * `UIStore.applyEvent` keeps sequencing (drop duplicates, resync on a seq gap)
 * and delegates the domain mutation here, grouped by domain so each table stays
 * small instead of one giant switch. Each domain declares the slice of the
 * store it actually calls (`AgentEventCtx`, `ContentEventCtx`, `SessionEventCtx`,
 * `AuthEventCtx`, `StreamCtx`, `UpdateTarget`) and types its own handler with
 * it; `EventCtx` below is the aggregate those slices add up to, and handlers
 * stay pure with respect to the rest.
 */
import { AGENT_EVENT_HANDLERS, APPROVAL_EVENT_HANDLERS, type AgentEventCtx } from './store-agent-events'
import { AUTH_EVENT_HANDLERS, type AuthEventCtx } from './store-auth-events'
import { CONTENT_EVENT_HANDLERS, SESSION_EVENT_HANDLERS, type ContentEventCtx, type SessionEventCtx } from './store-content-events'
import { UPDATE_EVENT_HANDLERS, type UpdateTarget } from './store-update'
import type { StreamCtx } from './store-streams'

/** The aggregate of the per-domain slices: everything a handler may reach for.
 *  The domain modules declare the slices they call; UIStore satisfies the whole
 *  aggregate structurally (`implements EventCtx`) and passes itself as `this`. */
export type EventCtx = AgentEventCtx &
  ContentEventCtx &
  SessionEventCtx &
  AuthEventCtx &
  StreamCtx &
  UpdateTarget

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
