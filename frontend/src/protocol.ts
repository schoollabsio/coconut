/**
 * Mirror of internal/protocol/protocol.go — keep in sync manually.
 * See docs/plans/PLAN.md §4-5 and the Go package doc for semantic notes
 * (cumulative stream payloads; approve-only decisions).
 *
 * Deliberate divergences from the Go mirror (documented + pinned in
 * protocol.test.ts — never silent; see issue #137):
 *   (a) `seq` is optional (`seq?: number`) on ChatMessage/ToolCall, while the
 *       Go wire always emits it (json:"seq", no omitempty —
 *       internal/protocol/protocol.go:418/:456). In-flight streaming messages
 *       constructed locally (store-streams.ts) have no seq yet and the
 *       timeline tolerates them (compareAtoms).
 *   (b) 'awaiting_approval' is admitted in the AgentStatus union as Go's
 *       legacy approval status (StatusAwaitingApprovalLegacy,
 *       internal/protocol/protocol.go:403; emitted by normalize.go:536 via
 *       setStatus and carried verbatim in snapshots — state.go:157).
 */

import type { AuthEvent, AuthPrompt, CredentialInfo } from './auth-protocol'

export * from './auth-protocol'

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------

export interface Command {
  type: 'command'
  id: string
  name: string
  payload?: unknown
}

export interface CommandResponse<T = unknown> {
  type: 'command_response'
  commandId: string
  ok: boolean
  payload?: T
  error?: { code: string; message: string }
}

export interface BackendEvent<T = unknown> {
  type: 'event'
  seq: number
  name: string
  payload?: T
  timestamp: number
  correlationId?: string
}

export interface StreamMessage<T = unknown> {
  type: 'stream'
  name: string
  payload?: T
}

export interface SnapshotMessage {
  type: 'snapshot'
  seq: number
  state: SnapshotState
  /** The calling window's name — the sender tag for 'backend' events.
   *  v3 broadcasts custom events to every window; the store drops
   *  envelopes whose sender is not this window. */
  windowName?: string
}

export interface ErrorMessage {
  type: 'error'
  code: string
  message: string
}

export type BackendMessage = BackendEvent | StreamMessage | SnapshotMessage | ErrorMessage

// ---------------------------------------------------------------------------
// Command names
// ---------------------------------------------------------------------------

export const Cmd = {
  SessionRestore: 'session.restore',
  AgentOpen: 'agent.open',
  AgentRename: 'agent.rename',
  AgentReset: 'agent.reset',
  AgentList: 'agent.list',
  AgentPromptGet: 'agent.prompt.get',
  AgentPromptSet: 'agent.prompt.set',
  AgentThinkingGet: 'agent.thinking.get',
  AgentThinkingSet: 'agent.thinking.set',
  WorkspacePick: 'workspace.pick',
  WorkspaceSet: 'workspace.set',
  AgentStart: 'agent.start',
  AgentCancel: 'agent.cancel',
  ApprovalRespond: 'agent.approval.respond',
  ContentSelect: 'content.select',
  SettingsGet: 'settings.get',
  SettingsSave: 'settings.save',
  SettingsValidate: 'settings.validate',
  ConfigurationGet: 'configuration.get',
  ConfigurationSelect: 'configuration.select',
  ConfigurationWhitelistSave: 'configuration.whitelist.save',
  WindowNew: 'window.new',
  AppVersion: 'app.version',

  // Auth (provider credentials via the coconut-login helper)
  AuthStatus: 'auth.status',
  AuthLogin: 'auth.login',
  AuthLoginPrompt: 'auth.login.prompt',
  AuthLoginCancel: 'auth.login.cancel',
  AuthLogout: 'auth.logout',
  AuthSetApiKey: 'auth.set_api_key',
  AuthModels: 'auth.models',

  // Custom providers (settings.yaml providers: entries — issue #105)
  CustomProviderList: 'custom_provider.list',
  CustomProviderDiscover: 'custom_provider.discover_models',
  CustomProviderSave: 'custom_provider.save',
  CustomProviderRemove: 'custom_provider.remove',

  // Update (issue #102) — engine-level commands, intercepted off-actor in
  // Engine.HandleCommand (the workspace.pick pattern). update.check forwards
  // its result to the actor, which emits update.available with the window's
  // real seq for a fresh strictly-newer verdict.
  UpdateCheck: 'update.check', // check releases/latest (24h cache; bypassCache refetches)
  UpdateInstall: 'update.install', // download + verify + stage + swap the running .app
  UpdateOpenRelease: 'update.open_release', // open the cached release page in the browser
} as const

// ---------------------------------------------------------------------------
// Event names
// ---------------------------------------------------------------------------

export const Ev = {
  SessionRestored: 'session.restored',
  WorkspaceChanged: 'workspace.changed',
  AgentReset: 'agent.session.reset',
  AgentStarted: 'agent.started',
  AgentStatusChanged: 'agent.status.changed',
  AgentMessage: 'agent.message.appended',
  AgentToolStarted: 'agent.tool.started',
  AgentToolCompleted: 'agent.tool.completed',
  ApprovalRequested: 'agent.approval.requested',
  ApprovalResolved: 'agent.approval.resolved',
  AgentCompleted: 'agent.completed',
  AgentFailed: 'agent.failed',
  SidecarLost: 'agent.sidecar.lost',
  ContentUpdated: 'content.updated',
  ContentLibraryChanged: 'content.library.changed',
  WindowStateChanged: 'window.state.changed',
  SettingsChanged: 'settings.changed',
  Notification: 'notification.created',
  CompactionChanged: 'compaction.changed',
  AgentThinkingCompleted: 'agent.thinking.completed',
  AgentPromptChanged: 'agent.prompt.changed',
  AgentThinkingChanged: 'agent.thinking.changed',
  AgentModelChanged: 'agent.model.changed',

  // Auth login flow (all carry a loginId)
  AuthLoginStarted: 'auth.login.started',
  AuthLoginStep: 'auth.login.step',
  AuthLoginPrompt: 'auth.login.prompt',
  AuthLoginCompleted: 'auth.login.completed',
  AuthLoginCancelled: 'auth.login.cancelled',
  AuthLoginFailed: 'auth.login.failed',

  // Engine-emitted backend event (issue #102): emitted by the engine's
  // update.check intercept via emitEvent — it carries the window's real
  // seq and flows through the dedupe/gap-resync pipeline. Only a fresh
  // strictly-newer check emits it; payload byte-identical to the
  // update.check response.
  UpdateAvailable: 'update.available',
} as const

export const Stream = {
  AgentToken: 'agent.token',
  ToolOutput: 'agent.tool.output',
  AgentThinking: 'agent.thinking',
} as const

// ---------------------------------------------------------------------------
// Domain view models
// ---------------------------------------------------------------------------

// AgentStatus values - full granularity for all agent phases (Option E).
// Kept for backward compatibility but extended for tool execution phases.
export type AgentStatus =
  | 'idle'
  | 'reasoning'
  | 'generating'
  | 'running_tool'
  | 'awaiting_tool_approval'
  // @deprecated — legacy wire value; kept for backward compat, treat as awaiting_tool_approval
  | 'awaiting_approval'
  | 'error'

// Status constants for easier comparison.
export const Status = {
  Idle: 'idle',
  Reasoning: 'reasoning',
  Generating: 'generating',
  RunningTool: 'running_tool',
  AwaitingToolApproval: 'awaiting_tool_approval',
  /** @deprecated — legacy wire value; kept for backward compat, treat as awaiting_tool_approval */
  AwaitingApprovalLegacy: 'awaiting_approval',
  Error: 'error',
} as const

/** @deprecated Use Status.Reasoning or status === 'reasoning' */
export const StatusThinking = 'reasoning'

/** @deprecated Use Status.Generating or status === 'generating' */
export const StatusStreaming = 'generating'

// AgentStatus type already exported above
// Re-export helper functions: isBusy, isToolStatus, getStatusLabel

export interface ChatMessage {
  id: string
  // optional: backend always emits seq (Go wire json:"seq", no omitempty — protocol.go:418/:456), but in-flight streaming messages constructed locally (store-streams.ts) have no seq yet and the timeline tolerates them (compareAtoms)
  seq?: number
  role: 'user' | 'assistant'
  text: string
  streaming?: boolean
  thinking?: string
  thinkingDone?: boolean
  thinkingMs?: number
}

export type ToolCallStatus = 'running' | 'done' | 'error' | 'pending_approval' | 'dismissed'

export interface ToolCall {
  id: string
  // optional: backend always emits seq (Go wire json:"seq", no omitempty — protocol.go:418/:456), but in-flight streaming messages constructed locally (store-streams.ts) have no seq yet and the timeline tolerates them (compareAtoms)
  seq?: number
  tool: string
  label: string
  path?: string
  what?: string
  why?: string
  steps?: string[]
  command?: string
  diff?: string
  output?: string
  status: ToolCallStatus
  approvalId?: string
  groupLabel?: string // agent-assigned label for tool call grouping
}

export interface ApprovalRequest {
  id: string
  kind: 'propose_edit' | 'bash'
  title: string
  /** Originating tool call — exact match for the call that requested this approval. */
  toolCallId?: string
  path?: string
  what?: string
  why?: string
  steps?: string[]
  diff?: string
  command?: string
}

export interface ContentDoc {
  path: string
  content: string
  format?: 'markdown' | 'html'
  updatedAt: number
  /** Project file a file-mode entry was snapshotted from (empty for composed docs). */
  sourcePath?: string
}

/** compaction.changed payload: a context-compaction lifecycle transition. The
 *  summarization itself lives in the sidecar; only this display signal is
 *  produced client-side. */
export interface CompactionPayload {
  phase: 'compacting' | 'compacted'
  /** Summary of the compacted context, when the backend provided one. */
  summary?: string
}

/** One persisted document in an agent's content library. */
export interface ContentEntry {
  name: string // file name within the content dir (= id)
  format: 'markdown' | 'html'
  sizeBytes: number
  updatedAt: number // unix ms; library sorts newest first
}

/** content.library.changed payload (wholesale replace). */
export interface ContentLibraryPayload {
  entries: ContentEntry[]
}

/** content.select payload. */
export interface ContentSelectPayload {
  name: string
}

export interface WorkspaceInfo {
  path: string
  name: string
  /** The user's home directory; the client collapses a leading home prefix to ~. */
  homeDir?: string
}

/** One settings validation finding; "error" blocks saving. */
export interface ConfigProblem {
  severity: 'error' | 'warning'
  message: string
}

export interface ConfigurationPayload {
  provider: string
  model: string
  bashWhitelist: string[]
  environmentWhitelist?: string[]
  /** Blocks structured saves until settings.yaml is repaired. */
  warning?: string
  /** Informational: lists what the one-time configuration migration changed. */
  notice?: string
}

export interface ConfigurationSelectPayload {
  provider: string
  model: string
}

export interface ConfigurationWhitelistSavePayload {
  entries: string[]
}
export interface SettingsValidateResult {
  valid: boolean
  problems: ConfigProblem[]
}

// ---------------------------------------------------------------------------
// Auth (login helper) payloads
// ---------------------------------------------------------------------------

export type AuthType = 'oauth' | 'api_key'

export interface AuthLoginStartPayload {
  provider: string
  authType: AuthType
}

/** Answers a login prompt. Cancel=true dismisses the step. */
export interface AuthLoginPromptPayload {
  promptId: string
  value?: string
  cancel?: boolean
}

export interface AuthLoginCancelPayload {
  loginId: string
}

export interface AuthProviderPayload {
  provider: string
}

export interface AuthSetApiKeyPayload {
  provider: string
  key: string
}

export interface AuthModelsPayload {
  provider?: string
}

/** One provider in auth.status results. */
export interface AuthProviderStatus {
  id: string
  name: string
  oauth: boolean
  apiKey: boolean
  configured: boolean
  source?: string
  type?: 'oauth' | 'api_key' | 'custom'
}

export interface AuthStatusResult {
  providers: AuthProviderStatus[]
  credentials: CredentialInfo[]
  activeProvider?: string
  /** Raw settings.yaml model: value (may be provider-prefixed or :thinking-suffixed). */
  activeModel?: string
}

export interface AuthModel {
  id: string
  name: string
  provider: string
  contextWindow?: number
  reasoning?: boolean
}

// ---------------------------------------------------------------------------
// Custom providers (providers: entries in settings.yaml — issue #105)
// Types live in ./custom-provider-protocol (max-lines ratchet); re-exported
// here so consumers keep importing them from '../../protocol'.
// ---------------------------------------------------------------------------
export * from './custom-provider-protocol'
// pi AuthEvent / AuthPrompt shapes (forwarded by the helper)
export interface AuthLoginStepPayload {
  loginId: string
  event: AuthEvent
}

export interface AuthLoginPromptEvent {
  loginId: string
  promptId: string
  prompt: AuthPrompt
}

export interface AuthLoginDonePayload {
  loginId: string
  provider: string
}

export interface AuthLoginErrorPayload {
  loginId: string
  message: string
}

/** window.new payload: open a sibling window. Two boot modes:
 *  - agent boot: workspace + agentSlug (optionally agentName/sessionFile)
 *  - fresh boot: { fresh: true } opens a window with nothing selected
 *    (choose-workspace empty state); all other fields optional/ignored. */
export interface WindowNewPayload {
  workspace?: string
  agentSlug?: string
  agentName?: string
  sessionFile?: string
  /** true: blank window — no workspace/agent selected (issue #106). */
  fresh?: boolean
}

// ---------------------------------------------------------------------------
// Update payloads (issue #102 — mirror of internal/protocol/protocol.go)
// moved to ./update-protocol.ts (max-lines budget) and re-exported below.
// (AppVersionPayload moved there too during the #139 merge: type-only move,
// re-exported via `export *` so all existing imports keep working.)
// ---------------------------------------------------------------------------

import type { UpdateCheckResult } from './update-protocol'

export * from './update-protocol'

export interface AgentState {
  status: AgentStatus
  messages: ChatMessage[]
  toolCalls: ToolCall[]
}

// Helper to check if status indicates the agent is busy.
export function isBusy(status: AgentStatus): boolean {
  return status !== 'idle' && status !== 'error'
}

// Helper to check if status indicates tool execution.
export function isToolStatus(status: AgentStatus): boolean {
  return status === 'running_tool' || status === 'awaiting_tool_approval' || status === 'awaiting_approval'
}

// Helper to get the loading label for a status.
export function getStatusLabel(status: AgentStatus): string {
  switch (status) {
    case 'reasoning':
      return 'Thinking...'
    case 'generating':
      return 'Generating...'
    case 'running_tool':
      return 'Tool running...'
    // 'awaiting_approval' is Go's legacy wire value (StatusAwaitingApprovalLegacy) — same label as its modern equivalent.
    case 'awaiting_tool_approval':
    case 'awaiting_approval':
      return 'waiting for your approval...'
    default:
      return ''
  }
}

export interface SnapshotState {
  agentName: string
  agentSlug: string
  workspace: WorkspaceInfo
  agent: AgentState
  content: ContentDoc | null
  contentLibrary?: ContentEntry[]
  pendingApprovals: ApprovalRequest[]
  settings: ConfigurationPayload
  thinkingLevel?: string
  /** Update-feature slice (issue #102): always present on the wire; the
   *  store handler + snapshot patch are #103's scope. */
  update?: UpdateCheckResult
}

/** One agent in a workspace scan (agent.list / workspace.changed). */
export interface AgentSummary {
  slug: string
  name: string
  current: boolean
  sessions: SessionSummary[]
  /** Agent has a custom system-prompt.md on disk (picker badge). */
  hasSystemPrompt?: boolean
}

/** agent.prompt.get payload. */
export interface AgentPromptGetPayload {
  slug: string
}

/** agent.prompt.set payload; an empty prompt clears the file. */
export interface AgentPromptSetPayload {
  slug: string
  prompt: string
}

/** agent.prompt.get / agent.prompt.set result. */
export interface AgentPromptResult {
  slug: string
  prompt: string
}

/** agent.thinking.set payload. */
export interface ThinkingSetPayload {
  level: string
}

/** agent.thinking.get response: the live level plus the levels the model supports. */
export interface ThinkingGetResult {
  level: string
  levels: string[]
}

/** agent.model.changed event payload. */
export type ModelChangedPayload = { provider: string; model: string }

/** agent.thinking.changed event payload. */
export interface ThinkingChangedPayload {
  level: string
}

export interface SessionSummary {
  file: string
  startedAt: string // RFC3339
  modifiedAt: string // RFC3339
  sizeBytes: number
  preview?: string
  current: boolean
}

/** workspace.changed event payload. */
export interface WorkspaceChangedPayload {
  workspace: WorkspaceInfo
  agents: AgentSummary[]
  needsPick: boolean
}

export interface TokenPayload {
  messageId: string
  text: string // cumulative
}

export interface ThinkingPayload {
  messageId: string
  text: string // cumulative reasoning content
}

export interface ThinkingCompletedPayload {
  messageId: string
  durationMs: number
}

export interface WindowStatePayload {
  fullscreen: boolean
}

export type ApprovalDecision = 'allow' | 'dismiss'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let cmdCounter = 0

export function makeCommand(name: string, payload?: unknown): Command {
  cmdCounter += 1
  return { type: 'command', id: `cmd_${Date.now()}_${cmdCounter}`, name, payload }
}
