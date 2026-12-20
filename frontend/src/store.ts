/**
 * UIStore — the single client-side state store (docs/plans/PLAN.md §7.3).
 *
 * The store derives UI state from backend events/snapshots; it does not
 * own domain truth. Framework-free with a React binding via
 * useSyncExternalStore.
 */

import { useSyncExternalStore } from 'react'
import type {
  AgentSummary,
  AuthLoginStartPayload,
  AuthModel,
  AuthStatusResult,
  BackendEvent,
  BackendMessage,
  SnapshotMessage,
  StreamMessage,
  UpdateCheckResult,
} from './protocol'
import type { EventCtx } from './store-events'
import { EVENT_HANDLERS } from './store-events'
import type { DiffPin, Notification, UIState } from './store-state'
import { initialState } from './store-state'
import { snapshotPatch } from './store-snapshot'
import { applyStreamPayload } from './store-streams'
import { addGroupKey, removeGroupKey, toggleGroupKey } from './group-state'
import type { ApprovalDecision } from './approval-actions'
import {
  disableClocks as disableAutoClocks,
  enableClocks as enableAutoClocks,
  spendClock as spendAutoClock,
  sweepDueClocks as sweepAutoClocks,
  syncClocks as syncAutoClocks,
  type ClockTimers,
} from './store-clocks'
import * as settingsDrafts from './store-draft'
import * as authActions from './store-auth'
import * as updateActions from './store-update'

// The state shape lives in storeState.ts; re-exported so existing call sites
// keep importing these types from './store'.
export type { AuthLoginFlow, AuthState, DiffPin, Notification, UIState } from './store-state'

type Listener = () => void

/**
 * The UI store. The members the handler/stream modules need (`state`, `set`,
 * `setAgent`, `finalized`) are public only because those modules live outside
 * the class — treat them as store-internal rather than part of its API.
 */
export class UIStore implements EventCtx {
  state: UIState = initialState

  private listeners = new Set<Listener>()
  /** Stream payloads buffered until the next animation frame (§10.2). */
  private streamBuffer = new Map<string, unknown>()
  private rafScheduled = false
  private notifCounter = 0
  /** Message ids finalized via `agent.message.appended`. A token/thinking
   *  stream buffered in the rAF queue can flush *after* the finalization
   *  event (streams are unsequenced); it carries no new text and must not
   *  re-mark the message as streaming — that would swap StreamingText back
   *  in and re-fade the tail from opacity 0 (end-of-message flicker).
   *  The status guard alone doesn't cover this window (agent_settled may
   *  not have arrived yet). Cleared on snapshot/reset; ids are unique per
   *  run, so no collisions. */
  finalized = new Set<string>()

  /** Filled in by the bootstrapper; used for seq-gap recovery. */
  resync: (() => void) | null = null

  /** This window's sender tag (from the snapshot). Envelopes sent to
   *  other windows are dropped — v3 broadcasts custom events app-wide. */
  windowName: string | null = null

  subscribe = (listener: Listener): () => void => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify() {
    for (const l of this.listeners) l()
  }

  getSnapshot = (): UIState => this.state

  set(patch: Partial<UIState>) {
    this.state = { ...this.state, ...patch }
    this.notify()
  }

  // ------------------------------------------------------------------
  // local UI events (docs/plans/PLAN.md §6.3 style)
  // ------------------------------------------------------------------

  setAgentNameLocal(name: string) {
    this.set({ agentName: name })
  }
  setNeedsWorkspace(needs: boolean) {
    this.set({ needsWorkspace: needs })
  }
  openAgentPicker(agents: AgentSummary[]) {
    this.set({ agentPickerOpen: true, agentList: agents })
  }
  closeAgentPicker() {
    this.set({ agentPickerOpen: false })
  }
  /** Update an agent's hasSystemPrompt badge locally after a save/clear. */
  setAgentHasPrompt(slug: string, has: boolean) {
    this.set({
      agentList: this.state.agentList.map((a) => (a.slug === slug ? { ...a, hasSystemPrompt: has } : a)),
    })
  }
  setSettingsOpen(open: boolean) {
    this.set({ settingsOpen: open })
  }

  /** Update slice (issue #103): the single wholesale-replace helper, shared
   *  by the update.available event handler and the bootstrap hook (logic
   *  lives in store-update.ts, the store-draft/store-auth pattern). */
  applyUpdateResult(result: UpdateCheckResult) { updateActions.applyUpdateResult(this, result) }

  /** Open / close the content modal (document icon, show_content, Compacted rail). */
  setContentModalOpen(open: boolean) {
    this.set({ contentModalOpen: open })
  }

  /** Advanced-pane working draft (settings.yaml text the user is editing).
   *  Kept in the store so it survives tab switches and modal close/reopen.
   *  Passing null discards it. */
  setSettingsDraft(text: string | null) {
    settingsDrafts.setSettingsDraft(this, text)
  }

  focusApproval(id: string | null) {
    // Content pin + diff pin survive: approval focus is chat-only (⌘⏎ + ring).
    this.set({ focusedApprovalId: id, focusedToolCallId: null })
  }

  focusToolCall(id: string | null) {
    // Content pin + diff pin survive: the tool view wins precedence but must
    // not destroy the other pins.
    this.set({ focusedToolCallId: id, focusedApprovalId: null })
  }

  /** Pin the panel to a content-library entry (user-driven). The entry's
   *  document arrives via content.updated after the content.select command. */
  pinContent() {
    this.set({ contentPinned: true, focusedApprovalId: null, focusedToolCallId: null, diffPin: null })
  }

  /** Pin the modal to a diff view (from a "view diff ⤢" link). Deliberate,
   *  user-driven: wins over a transient tool-call focus (cleared here) but not
   *  over approval focus (⌘⏎ target). The pin survives resync; the ✕ in the
   *  modal header is the way out. */
  pinDiff(pin: DiffPin) {
    this.set({ diffPin: pin, focusedToolCallId: null })
  }

  // ------------------------------------------------------------------
  // auth (settings → Provider panel)
  // ------------------------------------------------------------------

  setAuthStatus(status: AuthStatusResult | null) {
    authActions.setAuthStatus(this, status)
  }

  /** Cache one provider's auth.models result (keyed by provider id). */
  setAuthModels(models: AuthModel[], provider: string) {
    authActions.setAuthModels(this, models, provider)
  }

  /** Drop every cached auth.models result so the next read refetches it.
   *  Called when settings change — models.json may have been rewritten. */
  clearAuthModels() {
    authActions.clearAuthModels(this)
  }

  /** Begin tracking a login flow (from the auth.login response). */
  beginAuthLogin(payload: AuthLoginStartPayload & { loginId: string }) {
    authActions.beginAuthLogin(this, payload)
  }

  /** Drop a finished flow (user closed the panel after the outcome). */
  clearAuthLogin() {
    authActions.clearAuthLogin(this)
  }
  dismissNotification(id: number) {
    this.set({ notifications: this.state.notifications.filter((n) => n.id !== id) })
  }

  // ------------------------------------------------------------------
  // tool call group expansion state (local UI state)
  // ------------------------------------------------------------------

  toggleGroup(key: string) {
    this.set({ expandedGroups: toggleGroupKey(this.state.expandedGroups, key) })
  }
  collapseGroup(key: string) {
    if (!this.state.expandedGroups.has(key)) return
    this.set({ expandedGroups: removeGroupKey(this.state.expandedGroups, key) })
  }
  expandGroup(key: string) {
    if (this.state.expandedGroups.has(key)) return
    this.set({ expandedGroups: addGroupKey(this.state.expandedGroups, key) })
  }

  // ------------------------------------------------------------------
  // auto-approve: reading-time approval timeouts
  // Timing lives in storeClocks.ts, the arithmetic in autoApprove.ts. Firing
  // sends the ordinary agent.approval.respond, so the backend cannot tell a
  // timer from a click (Q5) and nothing here is domain truth.
  // ------------------------------------------------------------------

  /** Injected by the bootstrapper alongside `resync`: the transport for one
   *  approval decision. Kept out of the store so the timer is testable with a
   *  fake sender (and the store keeps its no-Wails import graph). */
  respondApproval: ((approvalId: string, decision: ApprovalDecision) => Promise<boolean>) | null = null

  private clocks: ClockTimers = new Map()

  /** Re-derive the clocks from the current pending set — a newly pending
   *  approval gets one, an existing one keeps what it had, resolved ones are
   *  dropped. Clears everything while off. */
  syncClocks(): void {
    syncAutoClocks(this, this.clocks)
  }

  /** Fire any clock that is already overdue. Called when the window comes back:
   *  a hidden one throttles its timers and a suspended machine sleeps clean
   *  through deadlines, so a card must not go on counting down a decision that
   *  fell due minutes ago. */
  sweepApprovalClocks(): void {
    sweepAutoClocks(this, this.clocks)
  }

  /** The header switch, and it is forward-only: turning it on does NOT light a
   *  countdown under an approval that was already waiting — those stay theirs
   *  to decide, marked untimed — so only requests arriving from now on are ever
   *  armed. Turning it off kills every clock immediately. */
  setAutoApprove(on: boolean) {
    if (on === this.state.autoApprove.on) return
    if (on) enableAutoClocks(this, this.clocks)
    else disableAutoClocks(this, this.clocks)
  }

  /** A card's "cancel timer": this decision is the user's to make by hand, so
   *  its clock is spent for good — no resume, no re-arming later. */
  cancelApprovalClock(approvalId: string) {
    if (this.state.autoApprove.deadlines[approvalId]?.mode !== 'running') return
    spendAutoClock(this, this.clocks, approvalId)
  }

  // ------------------------------------------------------------------
  // backend messages
  // ------------------------------------------------------------------

  applyBackendMessage(msg: BackendMessage, sender?: string) {
    // Window-scoping: v3 delivers every 'backend' envelope to every
    // window. Once we know our own windowName (from the snapshot), drop
    // envelopes sent to a different window.
    if (msg.type !== 'snapshot' && sender && this.windowName && sender !== this.windowName) {
      return
    }
    switch (msg.type) {
      case 'event':
        this.applyEvent(msg)
        return
      case 'stream':
        this.bufferStream(msg)
        return
      case 'snapshot':
        this.applySnapshot(msg)
        return
      case 'error':
        this.pushNotification('error', `${msg.code}: ${msg.message}`)
        return
    }
  }

  private applySnapshot(snap: SnapshotMessage) {
    // A snapshot is authoritative: drop buffered streams and the finalized-id
    // set (message ids may have been rebuilt) before adopting it wholesale.
    this.streamBuffer.clear()
    this.finalized.clear()
    if (snap.windowName) this.windowName = snap.windowName
    this.set(snapshotPatch(this.state, snap))
    // The snapshot is authoritative for what is pending, so the clocks are
    // re-derived from it (running ones survive by id; vanished ones are dropped).
    this.syncClocks()
  }

  private applyEvent(ev: BackendEvent) {
    // Seq-gap recovery (docs/plans/PLAN.md §8.4): a gap means we missed state;
    // resync via snapshot instead of applying out of order.
    if (ev.seq <= this.state.lastBackendSeq) return // duplicate/replay
    if (this.state.lastBackendSeq !== 0 && ev.seq !== this.state.lastBackendSeq + 1) {
      this.resync?.()
      return
    }
    this.state = { ...this.state, lastBackendSeq: ev.seq }
    // Domain mutation lives in the storeEvents tables (agent / approval /
    // content / session / auth); this stays a dispatch, not a 200-case switch.
    EVENT_HANDLERS[ev.name]?.(this, ev.payload)
    this.notify()
  }

  setAgent(patch: Partial<UIState['agent']>) {
    this.state = { ...this.state, agent: { ...this.state.agent, ...patch } }
  }

  pushNotification(level: Notification['level'], message: string) {
    if (!message) return
    const n: Notification = { id: ++this.notifCounter, level, message }
    this.state = { ...this.state, notifications: [...this.state.notifications, n].slice(-5) }
  }

  // ------------------------------------------------------------------
  // stream buffering (§10.2: flush via requestAnimationFrame)
  // ------------------------------------------------------------------

  private bufferStream(msg: StreamMessage) {
    this.streamBuffer.set(msg.name, msg.payload)
    if (this.rafScheduled) return
    this.rafScheduled = true
    requestAnimationFrame(() => {
      this.rafScheduled = false
      const pending = [...this.streamBuffer.entries()]
      this.streamBuffer.clear()
      for (const [name, payload] of pending) applyStreamPayload(this, name, payload)
      this.notify()
    })
  }

}

// ───────────────────────────────────────────────────────────────────────────
// React binding
// ---------------------------------------------------------------------------

export const store = new UIStore()

export function useUIState<T>(selector: (s: UIState) => T): T {
  return useSyncExternalStore(store.subscribe, () => selector(store.getSnapshot()))
}
