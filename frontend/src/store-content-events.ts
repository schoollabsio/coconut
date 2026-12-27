/**
 * Content-modal / session-lifecycle event handlers: what the modal shows,
 * workspace + session switches, and the local notification channel.
 *
 * Two tables, two slices: the content table only patches and notifies, while the
 * session table reads current state, resets the finalized set and asks the
 * bootstrapper for a fresh snapshot.
 */
import { Ev } from './protocol'
import type { CompactionPayload, ConfigurationPayload, ContentDoc, ContentLibraryPayload, WindowStatePayload, WorkspaceChangedPayload } from './protocol'
import type { Notification, UIState } from './store-state'

/** The slice the content handlers may touch: patch + notify, no state reads. */
export interface ContentEventCtx {
  set(patch: Partial<UIState>): void
  pushNotification(level: Notification['level'], message: string): void
}

export type ContentEventHandler = (ctx: ContentEventCtx, payload: unknown) => void

/** The slice the session handlers may touch: read the live session, reset it,
 *  and trigger a snapshot re-read when the backend history moved. */
export interface SessionEventCtx {
  state: UIState
  set(patch: Partial<UIState>): void
  /** Ids finalized by `agent.message.appended`; cleared on session reset. */
  finalized: Set<string>
  /** Ask the bootstrapper for a fresh snapshot (history rebuilt behind us). */
  resync: (() => void) | null
}

export type SessionEventHandler = (ctx: SessionEventCtx, payload: unknown) => void

export const CONTENT_EVENT_HANDLERS: Record<string, ContentEventHandler> = {
  [Ev.ContentUpdated]: (ctx, payload) => {
    const doc = (payload as ContentDoc | null) ?? null
    // Fresh agent output shows itself (the modal is the document surface now,
    // not the approval surface): pin on arrival, drop on null.
    ctx.set({ content: doc, focusedToolCallId: null, contentPinned: doc != null })
  },

  [Ev.ContentLibraryChanged]: (ctx, payload) => {
    const lp = payload as ContentLibraryPayload | undefined
    ctx.set({ contentLibrary: lp?.entries ?? [] })
  },

  [Ev.SettingsChanged]: (ctx, payload) => {
    const configuration = payload as ConfigurationPayload | undefined
    if (configuration) ctx.set({ configuration })
  },

  [Ev.WindowStateChanged]: (ctx, payload) => {
    ctx.set({ isFullscreen: (payload as WindowStatePayload).fullscreen })
  },

  [Ev.Notification]: (ctx, payload) => {
    const p = payload as { level?: Notification['level']; message?: string } | undefined
    ctx.pushNotification(p?.level ?? 'info', String(p?.message ?? ''))
  },

  // Context-compaction lifecycle. Drives the compaction rail (UX) rather than a
  // corner notification — the backend emits this instead of an info toast.
  [Ev.CompactionChanged]: (ctx, payload) => {
    const p = payload as CompactionPayload | undefined
    if (!p || !p.phase) return
    ctx.set({ compaction: { phase: p.phase, summary: p.summary } })
  },
}

export const SESSION_EVENT_HANDLERS: Record<string, SessionEventHandler> = {
  [Ev.WorkspaceChanged]: (ctx, payload) => {
    const wc = payload as WorkspaceChangedPayload
    ctx.set({ workspace: wc.workspace, needsWorkspace: false, agentPickerOpen: false })
    // Agents already exist: the picker doubles as the "pick one" prompt.
    if (wc.needsPick && wc.agents?.length) ctx.set({ agentPickerOpen: true, agentList: wc.agents })
  },

  [Ev.SessionRestored]: (ctx, payload) => {
    const p = payload as { agentName?: string; agentSlug?: string } | undefined
    ctx.set({
      agentName: p?.agentName || ctx.state.agentName,
      agentSlug: p?.agentSlug || ctx.state.agentSlug,
      needsWorkspace: false,
      agentPickerOpen: false,
    })
    // The backend rebuilt its message history (workspace/agent switch,
    // restore, crash restart) — pull the authoritative snapshot.
    ctx.resync?.()
  },

  [Ev.AgentReset]: (ctx) => {
    ctx.finalized.clear()
    ctx.set({
      agent: { status: 'idle', messages: [], toolCalls: [] },
      pendingApprovals: [],
      focusedApprovalId: null,
      focusedToolCallId: null,
      contentPinned: false,
      content: null,
      compaction: null, // a new session starts with no compaction rail
      diffPin: null, // a new session must not inherit a stale diff pin
      // contentLibrary survives: it is per-agent, not per-session.
      expandedGroups: new Set<string>(),
    })
  },
}
