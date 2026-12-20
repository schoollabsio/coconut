/**
 * The store's state shape (docs/plans/PLAN.md §7.3): types + initial value, no behavior.
 * store.ts re-exports these so existing call sites keep importing them from
 * './store'; the handler/helper modules import them from here.
 */
import type {
  AgentStatus,
  ApprovalRequest,
  AgentSummary,
  AuthEvent,
  AuthModel,
  AuthPrompt,
  AuthStatusResult,
  ChatMessage,
  ContentDoc,
  ContentEntry,
  ToolCall,
  UpdateCheckResult,
  WorkspaceInfo,
} from './protocol'
import type { Deadline } from './auto-approve'
import { loadDismissedUpdateKey } from './store-update'

/** A pinned diff view in the content modal. Local UI state — set by the user
 *  via a "view diff ⤢" link, copied at pin time (survives resync), cleared
 *  only by the ✕ in the modal header, a new agent/session reset, or the view
 *  being replaced. */
export interface DiffPin {
  title: string
  path: string
  diff: string
}

export interface Notification {
  id: number
  level: 'info' | 'warning' | 'error'
  message: string
}

/** Context-compaction lifecycle (UI/display only). Set by the backend's
 *  `compaction.changed` event; the compaction rail reads it. Null when idle.
 *  The actual summarization lives in the sidecar — this never owns domain
 *  truth. */
export interface CompactionState {
  phase: 'compacting' | 'compacted'
  /** Summary of the compacted context, when the backend provided one. */
  summary?: string
}

/** One in-flight login flow (auth.login.* events). */
export interface AuthLoginFlow {
  loginId: string
  provider: string
  /** notify events in arrival order (info / auth_url / device_code / progress). */
  steps: AuthEvent[]
  /** The prompt currently awaiting an answer, if any. */
  prompt: { promptId: string; prompt: AuthPrompt } | null
  /** Terminal state once reached; null while in flight. */
  result: 'completed' | 'cancelled' | 'failed' | null
  message?: string
}

export interface AuthState {
  /** auth.status result (providers + credential status). */
  status: AuthStatusResult | null
  /** auth.models results keyed by provider id — the composer combobox lists
   *  every signed-in provider's models, the Provider pane the selected one.
   *  A provider absent from the map has not been fetched (or was cleared).
   *  An empty array means the fetch landed with no models. */
  modelsByProvider: Record<string, AuthModel[]>
  /** Active login flow (at most one). */
  login: AuthLoginFlow | null
}

/** Auto-approve (reading-time approval timeouts). Purely client-side: the
 *  backend has no notion of a clock, so this slice never appears in a
 *  snapshot — it is re-derived from the pending set on every sync. */
export interface AutoApproveState {
  /** This window's master switch (the header chip). Off by default: the mode
   *  approves on silence, so it is opt-in — and per window. */
  on: boolean
  /** approvalId -> its clock. Cancelled / spent clocks stay in the map on
   *  purpose: they must survive re-plans so a decision the user took back is
   *  never quietly re-armed. */
  deadlines: Record<string, Deadline>
}

export interface UIState {
  connected: boolean
  lastBackendSeq: number
  agentName: string
  agentSlug: string
  workspace: WorkspaceInfo | null
  needsWorkspace: boolean
  /** Stamped binary version (Cmd.AppVersion; ldflags -X main.version, see
   *  docs/plans/update-feature-plan.md §2). Manager-level like `workspace` —
   *  fetched once at boot, NOT part of the backend snapshot. */
  version: string
  /** Update-feature slice (issue #103): backend truth (snapshot carry +
   *  update.available event, wholesale-replaced; the client never computes
   *  availability). Dismissal of the chip is local UI state next to it. */
  update: UpdateCheckResult
  /** Version-scoped local dismissal of the update chip (localStorage-backed):
   *  the latestVersion the user dismissed. A strictly newer latestVersion
   *  (i.e. any different key) re-shows the chip. NOT cleared by a
   *  workspace/session reset. */
  dismissedUpdateKey: string | null
  /** macOS fullscreen: traffic lights hidden, so the Header can drop its left padding. */
  isFullscreen: boolean
  agent: {
    status: AgentStatus
    messages: ChatMessage[]
    toolCalls: ToolCall[]
  }
  content: ContentDoc | null
  /** The agent's persisted content library (snapshot + content.library.changed), newest first. */
  contentLibrary: ContentEntry[]
  pendingApprovals: ApprovalRequest[]
  /** Approval currently focused in the content modal. */
  focusedApprovalId: string | null
  /** Tool call currently focused in the content modal. */
  focusedToolCallId: string | null
  /** User explicitly pinned the panel to a library entry: content beats the
   *  pending-approval fallback until focus moves or a new approval lands. */
  contentPinned: boolean
  /** Whether the content modal is open. Lifted into the store so a "Compacted"
   *  rail click or a show_content tool call can open it. */
  contentModalOpen: boolean
  /** User-pinned diff view (from a view-diff link). Local, not synced. */
  diffPin: DiffPin | null
  /** Raw settings.yaml text; edited in the settings modal. */
  settingsYaml: string | null
  /** Advanced-pane working draft (settings.yaml text the user is editing). Not
   *  backend truth — lives here so it survives tab switches and unmounts.
   *  Null when there is no draft (the disk file is the source of truth). */
  settingsDraft: string | null
  /** Live thinking level (runtime; seeded from the snapshot). */
  thinkingLevel: string
  settingsOpen: boolean
  /** Agent/session picker modal. */
  agentPickerOpen: boolean
  agentList: AgentSummary[]
  /** Provider auth (settings → Provider panel). Driven by auth.* commands
   *  + auth.login.* events; not part of the backend snapshot. */
  auth: AuthState
  notifications: Notification[]
  /** Context-compaction lifecycle (compaction UX). Null when idle. */
  compaction: CompactionState | null
  /** Expanded group keys for the tool call log (UI-only, not synced to backend). Groups default to collapsed. */
  expandedGroups: Set<string>
  /** Auto-approve clocks (UI-only; see AutoApproveState). */
  autoApprove: AutoApproveState
}

export const initialState: UIState = {
  connected: false,
  lastBackendSeq: 0,
  agentName: 'Untitled Agent',
  agentSlug: '',
  workspace: null,
  needsWorkspace: false,
  version: 'dev',
  update: defaultUpdateState(),
  dismissedUpdateKey: loadDismissedUpdateKey(),
  isFullscreen: false,
  agent: { status: 'idle', messages: [], toolCalls: [] },
  content: null,
  contentLibrary: [],
  pendingApprovals: [],
  focusedApprovalId: null,
  focusedToolCallId: null,
  contentPinned: false,
  contentModalOpen: false,
  diffPin: null,
  settingsYaml: null,
  settingsDraft: null,
  thinkingLevel: '',
  settingsOpen: false,
  agentPickerOpen: false,
  agentList: [],
  auth: {
    status: null,
    modelsByProvider: {},
    login: null,
  },
  notifications: [],
  compaction: null,
  expandedGroups: new Set<string>(),
  autoApprove: { on: false, deadlines: {} },
}

/** The quiet-state update slice. Used by initialState AND by the snapshot
 *  patch when a snapshot arrives without `update` (old backends). Returns a
 *  fresh object so no two state instances ever share it. */
export function defaultUpdateState(): UpdateCheckResult {
  return { available: false, currentVersion: 'dev', latestVersion: '', releaseUrl: '', notes: '', error: '' }
}
