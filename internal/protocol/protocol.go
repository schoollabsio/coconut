// Package protocol defines the shared command/event/snapshot envelope
// types exchanged between the Go backend and the React frontend.
//
// See docs/plans/PLAN.md §4-5. The v1 surface is a subset of the plan's catalog
// (no terminals/git/tabs yet). Two deliberate refinements:
//
//   - Stream messages (agent.token, agent.tool.output) carry CUMULATIVE
//     text for the in-flight item, not raw deltas. Transport is local,
//     so bandwidth is irrelevant and cumulative payloads are
//     self-healing if a stream message is dropped.
//   - Approval decisions are "allow" | "dismiss" (approve-only UX;
//     rejection is conversational via chat).
package protocol

import (
	"encoding/json"
	"fmt"
)

// ---------------------------------------------------------------------------
// Envelopes (docs/plans/PLAN.md §5.2)
// ---------------------------------------------------------------------------

// Command is a request from frontend to backend.
type Command struct {
	Type    string          `json:"type"` // always "command"
	ID      string          `json:"id"`
	Name    string          `json:"name"`
	Payload json.RawMessage `json:"payload,omitempty"`
}

// CommandResponse answers a Command. Domain failures are reported
// in-envelope via Error; transport-level failures never reach here.
type CommandResponse struct {
	Type      string     `json:"type"` // always "command_response"
	CommandID string     `json:"commandId"`
	OK        bool       `json:"ok"`
	Payload   any        `json:"payload,omitempty"`
	Error     *ErrorInfo `json:"error,omitempty"`
}

type ErrorInfo struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Event is a sequenced fact emitted by the backend (docs/plans/PLAN.md §5.5).
type Event struct {
	Type          string `json:"type"` // always "event"
	Seq           uint64 `json:"seq"`
	Name          string `json:"name"`
	Payload       any    `json:"payload,omitempty"`
	Timestamp     int64  `json:"timestamp"` // unix ms
	CorrelationID string `json:"correlationId,omitempty"`
}

// Stream is a high-frequency, unsequenced message (docs/plans/PLAN.md §5.8).
// Payloads are cumulative for the in-flight item (see package doc).
type Stream struct {
	Type    string `json:"type"` // always "stream"
	Name    string `json:"name"`
	Payload any    `json:"payload,omitempty"`
}

// Snapshot replaces backend-derived frontend state (docs/plans/PLAN.md §5.6).
type Snapshot struct {
	Type  string        `json:"type"` // always "snapshot"
	Seq   uint64        `json:"seq"`
	State SnapshotState `json:"state"`
}

// ErrorMessage is a standalone backend error (docs/plans/PLAN.md §5.7).
type ErrorMessage struct {
	Type    string `json:"type"` // always "error"
	Code    string `json:"code"`
	Message string `json:"message"`
}

// ---------------------------------------------------------------------------
// Command names (docs/plans/PLAN.md §6.1, v1 subset)
// ---------------------------------------------------------------------------

const (
	CmdSessionRestore         = "session.restore" // startup bootstrap: reopen last agent
	CmdAgentOpen              = "agent.open"      // open an agent (+ optional session)
	CmdAgentRename            = "agent.rename"
	CmdAgentReset             = "agent.reset"        // new underlying pi session, same agent
	CmdAgentList              = "agent.list"         // scan workspace agents + sessions
	CmdAgentPromptGet         = "agent.prompt.get"   // read an agent's custom system prompt
	CmdAgentPromptSet         = "agent.prompt.set"   // write (or clear) an agent's custom system prompt
	CmdAgentThinkingSet       = "agent.thinking.set" // set the live thinking level (runtime, no restart)
	CmdAgentThinkingGet       = "agent.thinking.get" // current level + the levels the model supports
	CmdWorkspacePick          = "workspace.pick"     // opens native dir picker
	CmdWorkspaceSet           = "workspace.set"
	CmdAgentStart             = "agent.start"
	CmdAgentCancel            = "agent.cancel"
	CmdApprovalRespond        = "agent.approval.respond"
	CmdContentSelect          = "content.select" // display a content-library entry
	CmdSettingsGet            = "settings.get"
	CmdSettingsSave           = "settings.save"
	CmdSettingsValidate       = "settings.validate"
	CmdConfigurationGet       = "configuration.get"    // secret-free provider/model/whitelist state
	CmdConfigurationSelect    = "configuration.select" // change provider/model, preserving the cheap model-switch path
	CmdConfigurationWhitelist = "configuration.whitelist.save"
	CmdWindowNew              = "window.new"  // open an agent in a NEW window
	CmdAppVersion             = "app.version" // stamped binary version (manager-level; no engine)

	// Auth (provider credentials via the coconut-login helper).
	CmdAuthStatus      = "auth.status"       // providers + credential status
	CmdAuthLogin       = "auth.login"        // start an OAuth/API-key login (async; progress via events)
	CmdAuthLoginPrompt = "auth.login.prompt" // answer a login prompt (or cancel it)
	CmdAuthLoginCancel = "auth.login.cancel" // abort an in-flight login
	CmdAuthLogout      = "auth.logout"       // remove a provider credential
	CmdAuthSetApiKey   = "auth.set_api_key"  // store an API key credential
	CmdAuthModels      = "auth.models"       // models usable with current credentials

	// Custom providers (settings.yaml providers: entries; issue #105).
	CmdCustomProviderList     = "custom_provider.list"            // custom providers defined under providers:
	CmdCustomProviderDiscover = "custom_provider.discover_models" // GET {baseUrl}/models for OpenAI-compatible APIs
	CmdCustomProviderSave     = "custom_provider.save"            // structured add/edit; secrets stay backend-side
	CmdCustomProviderRemove   = "custom_provider.remove"

	// Update (issue #102). Engine-level: intercepted off-actor in
	// Engine.HandleCommand (the workspace.pick pattern) BEFORE the inbox.
	// The engine injects the dependencies (stamped main.version,
	// ConfigDir, os.Executable target resolution, quit hook) into
	// internal/update. update.check forwards its result to the actor,
	// which sets domainState.update and emits update.available with the
	// window's real seq — only for a fresh strictly-newer verdict.
	CmdUpdateCheck       = "update.check"        // check releases/latest (24h cache; bypassCache refetches)
	CmdUpdateInstall     = "update.install"      // download + verify + stage + swap the running .app
	CmdUpdateOpenRelease = "update.open_release" // open the cached release page in the browser
)

// ---------------------------------------------------------------------------
// Event names (docs/plans/PLAN.md §6.2, v1 subset)
// ---------------------------------------------------------------------------

const (
	EvSessionRestored        = "session.restored" // agent opened / session switched
	EvWorkspaceChanged       = "workspace.changed"
	EvAgentReset             = "agent.session.reset" // new session started in place
	EvAgentStarted           = "agent.started"
	EvAgentStatusChanged     = "agent.status.changed"
	EvAgentMessage           = "agent.message.appended"
	EvAgentToolStarted       = "agent.tool.started"
	EvAgentToolCompleted     = "agent.tool.completed"
	EvApprovalRequested      = "agent.approval.requested"
	EvApprovalResolved       = "agent.approval.resolved"
	EvAgentCompleted         = "agent.completed"
	EvAgentFailed            = "agent.failed"
	EvSidecarLost            = "agent.sidecar.lost"
	EvContentUpdated         = "content.updated"
	EvContentLibraryChanged  = "content.library.changed" // library entries added/updated (ContentLibraryPayload)
	EvWindowStateChanged     = "window.state.changed"
	EvSettingsChanged        = "settings.changed"
	EvNotification           = "notification.created"
	EvCompactionChanged      = "compaction.changed" // context-compaction lifecycle (CompactionPayload)
	EvAgentThinkingCompleted = "agent.thinking.completed"
	EvAgentPromptChanged     = "agent.prompt.changed"   // custom system prompt saved/cleared
	EvAgentThinkingChanged   = "agent.thinking.changed" // live thinking-level changed (ThinkingChangedPayload)
	EvAgentModelChanged      = "agent.model.changed"    // live model configuration switched (ModelChangedPayload)

	// Auth login flow (all carry a loginId; the frontend renders the
	// steps as they arrive).
	EvAuthLoginStarted   = "auth.login.started"
	EvAuthLoginStep      = "auth.login.step"   // helper notify event (info/auth_url/device_code/progress)
	EvAuthLoginPrompt    = "auth.login.prompt" // helper prompt (text/secret/select/manual_code)
	EvAuthLoginCompleted = "auth.login.completed"
	EvAuthLoginCancelled = "auth.login.cancelled"
	EvAuthLoginFailed    = "auth.login.failed"

	// EvUpdateAvailable is an ENGINE-emitted backend event (issue #102):
	// emitted by the engine's update.check intercept via emitEvent, so it
	// carries the window's real seq and flows through the frontend's
	// dedupe/gap-resync pipeline like every other backend event. Only a
	// FRESH strictly-newer check emits it (a cache-served check emits no
	// event — the snapshot slice already carries the state); the payload
	// is byte-identical to the update.check response.
	EvUpdateAvailable = "update.available"
)

// Stream (unsequenced) names.
const (
	StreamAgentToken    = "agent.token" // payload: TokenPayload (cumulative)
	StreamToolOutput    = "agent.tool.output"
	StreamAgentThinking = "agent.thinking" // payload: ThinkingPayload (cumulative)
)

// ---------------------------------------------------------------------------
// Command payloads
// ---------------------------------------------------------------------------

type AgentRenamePayload struct {
	Name string `json:"name"`
}

// AgentOpenPayload selects an agent (by slug, or by name for a new agent)
// and optionally a specific session. New=true starts a fresh session even
// if the agent has a restorable one.
type AgentOpenPayload struct {
	Slug        string `json:"slug,omitempty"`
	Name        string `json:"name,omitempty"` // for "new agent": slugified server-side
	SessionFile string `json:"sessionFile,omitempty"`
	New         bool   `json:"new,omitempty"`
}

// AgentPromptGetPayload reads one agent's custom system prompt.
type AgentPromptGetPayload struct {
	Slug string `json:"slug"`
}

// AgentPromptSetPayload writes an agent's custom system prompt; an empty
// prompt clears it (the file is removed).
type AgentPromptSetPayload struct {
	Slug   string `json:"slug"`
	Prompt string `json:"prompt"`
}

// AgentPromptResult is the agent.prompt.get / agent.prompt.set payload.
type AgentPromptResult struct {
	Slug   string `json:"slug"`
	Prompt string `json:"prompt"`
}

// ThinkingSetPayload sets the live thinking level.
type ThinkingSetPayload struct {
	Level string `json:"level"`
}

// ThinkingGetResult is the agent.thinking.get response: the live level plus
// the levels the current model supports.
type ThinkingGetResult struct {
	Level  string   `json:"level"`
	Levels []string `json:"levels"`
}

// ModelChangedPayload is the agent.model.changed event payload.
type ModelChangedPayload struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
}

// ThinkingChangedPayload is the agent.thinking.changed event payload.
type ThinkingChangedPayload struct {
	Level string `json:"level"`
}

// AgentSummary is one agent in a workspace scan.
type AgentSummary struct {
	Slug     string           `json:"slug"`
	Name     string           `json:"name"`
	Current  bool             `json:"current"`
	Sessions []SessionSummary `json:"sessions"`
	// HasSystemPrompt marks agents with a custom system-prompt.md on disk;
	// the picker badges them without loading every prompt file.
	HasSystemPrompt bool `json:"hasSystemPrompt,omitempty"`
}

// SessionSummary is one transcript in a workspace scan.
type SessionSummary struct {
	File       string `json:"file"`
	StartedAt  string `json:"startedAt"`  // RFC3339, from the session header
	ModifiedAt string `json:"modifiedAt"` // RFC3339, file mtime (last activity)
	SizeBytes  int64  `json:"sizeBytes"`
	Preview    string `json:"preview,omitempty"` // first user message, truncated
	Current    bool   `json:"current"`
}

type WorkspaceSetPayload struct {
	Path string `json:"path"`
}

// WindowNewPayload opens a sibling window. Two boot modes:
//   - agent boot: Workspace + AgentSlug (AgentName/SessionFile optional)
//     open the given agent in the given workspace;
//   - fresh boot: Fresh=true opens a window with NOTHING selected (the
//     choose-workspace empty state); all other fields are optional/ignored.
type WindowNewPayload struct {
	Workspace   string `json:"workspace"`
	AgentSlug   string `json:"agentSlug"`
	AgentName   string `json:"agentName,omitempty"`   // window title
	SessionFile string `json:"sessionFile,omitempty"` // specific session (optional)
	Fresh       bool   `json:"fresh,omitempty"`       // blank window: no workspace/agent selected
}

// AppVersionPayload is the app.version response payload: the stamped
// binary version (ldflags -X main.version; see docs/plans/update-feature-plan.md).
type AppVersionPayload struct {
	Version string `json:"version"`
}

// ---------------------------------------------------------------------------
// Update payloads (issue #102 — keep frontend/src/protocol.ts in sync)
// ---------------------------------------------------------------------------

// UpdateCheckPayload is the update.check payload. BypassCache forces a
// fresh fetch of releases/latest, ignoring the 24h cache
// (<configDir>/update-cache.json). Absent/false → cache-first.
type UpdateCheckPayload struct {
	BypassCache bool `json:"bypassCache,omitempty"`
}

// UpdateCheckResult is the single schema shared by the update.check
// response, the update.available event payload, and the snapshot's
// update slice (byte-identical by construction: all marshal this struct).
// Only a strictly greater, strictly-semver release tag yields
// available: true; a dev/unparseable currentVersion is "not a release"
// (available: false); failures are silent (available: false + Error code,
// no event, no cache write).
type UpdateCheckResult struct {
	Available      bool   `json:"available"`
	CurrentVersion string `json:"currentVersion"`
	LatestVersion  string `json:"latestVersion,omitempty"` // verbatim release tag_name
	ReleaseURL     string `json:"releaseUrl,omitempty"`    // release html_url
	Notes          string `json:"notes,omitempty"`         // release body
	Error          string `json:"error,omitempty"`         // stable failure code ("" on success)
}

// UpdateInstallResult is the update.install payload. Started=true means
// the detached helper was spawned and the app is about to quit; every
// failure is an in-envelope error, never a payload.
type UpdateInstallResult struct {
	Started bool   `json:"started"`
	Tag     string `json:"tag,omitempty"`
}

// update.open_release is pinned with NO payload ("Cmd.UpdateOpenRelease
// — {}"): the engine always opens the CACHED release URL, and a
// missing/corrupt cache responds with an in-envelope error (page never
// opened). There is deliberately no request type for it.

type AgentStartPayload struct {
	Prompt string `json:"prompt"`
}

// Approval decisions.
const (
	DecisionAllow   = "allow"
	DecisionDismiss = "dismiss"
)

type ApprovalRespondPayload struct {
	ApprovalID string `json:"approvalId"`
	Decision   string `json:"decision"` // DecisionAllow | DecisionDismiss
}

// ContentSelectPayload picks a content-library entry to display.
type ContentSelectPayload struct {
	Name string `json:"name"`
}

// ContentEntry is one persisted document in an agent's content library
// (<workspace>/.coconut/agents/<slug>/content/). Name is the entry's id
// (the file name within the dir); UpdatedAt drives most-recent-first sort.
type ContentEntry struct {
	Name      string `json:"name"`
	Format    string `json:"format"` // "markdown" | "html", derived from the file extension
	SizeBytes int64  `json:"sizeBytes"`
	UpdatedAt int64  `json:"updatedAt"` // unix ms
}

// ContentLibraryPayload carries the full entry list on
// content.library.changed (small; wholesale replace beats deltas).
type ContentLibraryPayload struct {
	Entries []ContentEntry `json:"entries"`
}

// SettingsYAMLPayload is a disabled legacy request shape. Raw settings YAML
// commands return command_disabled; structured configuration is the active API.
type SettingsYAMLPayload struct {
	YAML string `json:"yaml"`
}

// SettingsSavePayload is retained only for disabled legacy command decoding.
type SettingsSavePayload struct {
	YAML string `json:"yaml"`
}

// SettingsValidatePayload is retained only for disabled legacy command decoding.
type SettingsValidatePayload struct {
	YAML string `json:"yaml"`
}

// ConfigurationPayload is the only settings shape exposed to the frontend.
// It deliberately contains no provider tokens, header values, raw YAML, or
// unknown pi fields. EnvironmentWhitelist identifies entries injected by
// COCONUT_BASH_WHITELIST so the UI can mark them as runtime-only. Warning
// blocks structured saves until settings.yaml is repaired; Notice is the
// informational counterpart listing what the one-time migration changed.
type ConfigurationPayload struct {
	Provider             string   `json:"provider"`
	Model                string   `json:"model"`
	BashWhitelist        []string `json:"bashWhitelist"`
	EnvironmentWhitelist []string `json:"environmentWhitelist,omitempty"`
	Warning              string   `json:"warning,omitempty"`
	Notice               string   `json:"notice,omitempty"`
}

type ConfigurationSelectPayload struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
}

type ConfigurationWhitelistSavePayload struct {
	Entries []string `json:"entries"`
}

// SettingsChangedPayload announces a safe configuration selection change.
type SettingsChangedPayload struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
}

// ConfigProblem is one settings validation finding; "error" blocks saving,
// "warning" is informational.
type ConfigProblem struct {
	Severity string `json:"severity"`
	Message  string `json:"message"`
}

type SettingsValidateResult struct {
	Valid    bool            `json:"valid"`
	Problems []ConfigProblem `json:"problems"`
}

// ---------------------------------------------------------------------------
// Auth (login helper) payloads
// ---------------------------------------------------------------------------

// AuthType values for auth.login.
const (
	AuthTypeOAuth  = "oauth"
	AuthTypeAPIKey = "api_key"
)

type AuthLoginStartPayload struct {
	Provider string `json:"provider"`
	AuthType string `json:"authType"` // AuthTypeOAuth | AuthTypeAPIKey
}

// AuthLoginPromptPayload answers a login prompt. Cancel=true (or empty
// value) dismisses the step.
type AuthLoginPromptPayload struct {
	PromptID string `json:"promptId"`
	Value    string `json:"value,omitempty"`
	Cancel   bool   `json:"cancel,omitempty"`
}

type AuthLoginCancelPayload struct {
	LoginID string `json:"loginId"`
}

type AuthProviderPayload struct {
	Provider string `json:"provider"`
}

type AuthSetApiKeyPayload struct {
	Provider string `json:"provider"`
	Key      string `json:"key"`
}

type AuthModelsPayload struct {
	Provider string `json:"provider,omitempty"` // empty = all providers
}

// AuthProviderStatus is one provider in auth.status results.
type AuthProviderStatus struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	OAuth      bool   `json:"oauth"`  // offers OAuth login
	APIKey     bool   `json:"apiKey"` // offers API-key entry
	Configured bool   `json:"configured"`
	Source     string `json:"source,omitempty"` // e.g. "OAuth", "ANTHROPIC_API_KEY"
	Type       string `json:"type,omitempty"`   // "oauth" | "api_key" | "custom"
}

// ---------------------------------------------------------------------------
// Custom providers (providers: entries in settings.yaml; issue #105)
// ---------------------------------------------------------------------------

// CustomProviderModelInput distinguishes an omitted Reasoning value (default
// on for new/discovered models) from an explicit unchecked (false) value.
type CustomProviderModelInput struct {
	ID            string `json:"id"`
	Name          string `json:"name,omitempty"`
	ContextWindow int    `json:"contextWindow,omitempty"`
	Reasoning     *bool  `json:"reasoning"`
}

type CustomProviderSavePayload struct {
	ID          string                     `json:"id"`
	OriginalID  string                     `json:"originalId,omitempty"`
	Name        string                     `json:"name,omitempty"`
	BaseURL     string                     `json:"baseUrl"`
	API         string                     `json:"api"`
	AuthHeader  *bool                      `json:"authHeader,omitempty"`
	APIKey      string                     `json:"apiKey,omitempty"` // empty preserves a saved token
	ClearAPIKey bool                       `json:"clearApiKey,omitempty"`
	Headers     map[string]string          `json:"headers,omitempty"`
	Models      []CustomProviderModelInput `json:"models"`
}

type CustomProviderRemovePayload struct {
	ID string `json:"id"`
}

// CustomProviderInfo is a secret-free custom-provider response.
type CustomProviderInfo struct {
	ID               string            `json:"id"`
	Name             string            `json:"name,omitempty"`
	BaseURL          string            `json:"baseUrl,omitempty"`
	API              string            `json:"api,omitempty"`
	HasAPIKey        bool              `json:"hasApiKey"`
	ProtectedHeaders []string          `json:"protectedHeaders,omitempty"`
	AuthHeader       *bool             `json:"authHeader,omitempty"`
	Headers          map[string]string `json:"headers,omitempty"`
	Models           []AuthModel       `json:"models,omitempty"`
}

type CustomProviderListResult struct {
	Providers  []CustomProviderInfo `json:"providers"`
	APIs       []string             `json:"apis"`       // pi's known API formats (dropdown)
	BuiltinIDs []string             `json:"builtinIds"` // built-in provider ids a custom id may not shadow
}

type CustomProviderDiscoverPayload struct {
	BaseURL string `json:"baseUrl"`
	API     string `json:"api"`
	// Deprecated request-only compatibility. New UI uses ProviderID so the
	// backend can supply the saved credential without returning it.
	APIKey     string            `json:"apiKey,omitempty"`
	ProviderID string            `json:"providerId,omitempty"`
	AuthHeader *bool             `json:"authHeader,omitempty"`
	Headers    map[string]string `json:"headers,omitempty"`
}

type CustomProviderDiscoverResult struct {
	Models []AuthModel `json:"models"` // discovered ids default to reasoning:true
}

type AuthStatusResult struct {
	Providers      []AuthProviderStatus `json:"providers"`
	Credentials    []CredentialInfo     `json:"credentials"`
	ActiveProvider string               `json:"activeProvider,omitempty"`
	ActiveModel    string               `json:"activeModel,omitempty"`
}

type CredentialInfo struct {
	ProviderID string `json:"providerId"`
	Type       string `json:"type"` // "oauth" | "api_key"
}

type AuthModel struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Provider      string `json:"provider"`
	ContextWindow int    `json:"contextWindow,omitempty"`
	// Reasoning is a pointer so an explicit false survives the wire: a plain
	// bool with omitempty drops false, and consumers read the missing key as
	// "default on", silently re-enabling thinking for a model the user
	// deliberately disabled. A nil pointer (key absent) keeps the default-on
	// meaning; an explicit false is always serialized.
	Reasoning *bool `json:"reasoning,omitempty"`
}

// BoolPtr returns a pointer to b, for the optional *bool payload fields whose
// explicit false must not be lost to an omitempty bool.
func BoolPtr(b bool) *bool { return &b }

// ---------------------------------------------------------------------------
// Domain view models (event payloads + snapshot state)
// ---------------------------------------------------------------------------

// AgentStatus values - full granularity for all agent phases (Option E).
// The 'thinking' and 'streaming' statuses are kept for backward compatibility
// but internally we use 'reasoning' and 'generating' for clarity.
const (
	StatusIdle                   = "idle"
	StatusReasoning              = "reasoning"              // was 'thinking'
	StatusGenerating             = "generating"             // was 'streaming'
	StatusRunningTool            = "running_tool"           // NEW: tool executing without approval
	StatusAwaitingToolApproval   = "awaiting_tool_approval" // NEW: tool needs approval
	StatusAwaitingApprovalLegacy = "awaiting_approval"      // deprecated, for backward compat
	StatusError                  = "error"
)

// Status aliases for backward compatibility with existing code.
// These map the old names to the new semantic names.
const (
	StatusThinking               = StatusReasoning              // alias
	StatusStreaming              = StatusGenerating             // alias
	StatusAwaitingApprovalCompat = StatusAwaitingToolApproval   // for approval workflows
	StatusAwaitingApproval       = StatusAwaitingApprovalLegacy // backward compat
)

type ChatMessage struct {
	ID           string `json:"id"`
	Seq          int64  `json:"seq"`
	Role         string `json:"role"` // "user" | "assistant"
	Text         string `json:"text"`
	Streaming    bool   `json:"streaming,omitempty"`
	Thinking     string `json:"thinking,omitempty"`     // accumulated reasoning content
	ThinkingDone bool   `json:"thinkingDone,omitempty"` // thinking block has ended
	ThinkingMs   int64  `json:"thinkingMs,omitempty"`   // duration of reasoning in milliseconds
}

// Tool call statuses.
const (
	ToolRunning         = "running"
	ToolDone            = "done"
	ToolError           = "error"
	ToolDismissed       = "dismissed"
	ToolPendingApproval = "pending_approval"
)

// Tool phases for status emission during tool execution.
const (
	ToolApprovalReasonEdit = "propose_edit"
	ToolApprovalReasonBash = "bash"
	ToolReasonRun          = "run"
	ToolReasonTool         = "tool"
)

// Helper function to determine if a tool call needs approval.
func NeedApproval(tool string) bool {
	switch tool {
	case "bash", "run", "propose_edit":
		return true
	default:
		return false
	}
}

type ToolCall struct {
	ID    string `json:"id"`
	Seq   int64  `json:"seq"`
	Tool  string `json:"tool"`           // pi toolName: read, run, propose_edit, show_content, …
	Label string `json:"label"`          // display line, e.g. "Read App.tsx"
	Path  string `json:"path,omitempty"` // primary file, if any
	What  string `json:"what,omitempty"` // approval's action description, if any
	// Why        string `json:"why,omitempty"`  // rationale for the tool call, if provided
	Why        string   `json:"why,omitempty"`     // rationale for the tool call, if provided
	Steps      []string `json:"steps,omitempty"`   // agent-written step breakdown (gated tools)
	Command    string   `json:"command,omitempty"` // raw command line (run tool)
	Diff       string   `json:"diff,omitempty"`    // unified diff text (pending propose_edit approval)
	Output     string   `json:"output,omitempty"`  // final tool output (result text, capped)
	Status     string   `json:"status"`
	ApprovalID string   `json:"approvalId,omitempty"`
	GroupLabel string   `json:"groupLabel,omitempty"` // agent-assigned label for tool call grouping
}

// Approval kinds.
const (
	ApprovalKindProposeEdit = "propose_edit"
	ApprovalKindBash        = "bash"
)

type ApprovalRequest struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"` // ApprovalKind*
	Title string `json:"title"`
	// ToolCallID ties the approval to its originating tool call. Always set
	// for tool-gated approvals; the frontend uses it for exact matching.
	ToolCallID string `json:"toolCallId,omitempty"`
	// propose_edit:
	Path  string   `json:"path,omitempty"`
	What  string   `json:"what,omitempty"`
	Why   string   `json:"why,omitempty"`
	Diff  string   `json:"diff,omitempty"` // unified diff text, rendered line-wise
	Steps []string `json:"steps,omitempty"`
	// bash:
	Command string `json:"command,omitempty"`
}

type ApprovalResolvedPayload struct {
	ApprovalID string `json:"approvalId"`
	Decision   string `json:"decision"`
}

type ContentDoc struct {
	Path      string `json:"path"`
	Content   string `json:"content"`
	Format    string `json:"format"`    // "markdown" (default) | "html"
	UpdatedAt int64  `json:"updatedAt"` // unix ms
	// SourcePath records the project file a Mode B (file) entry was
	// snapshotted from; empty for composed documents.
	SourcePath string `json:"sourcePath,omitempty"`
}

type WorkspaceInfo struct {
	Path    string `json:"path"`
	Name    string `json:"name"` // base name of the directory
	HomeDir string `json:"homeDir,omitempty"`
}

type AgentState struct {
	Status    string        `json:"status"`
	Messages  []ChatMessage `json:"messages"`
	ToolCalls []ToolCall    `json:"toolCalls"`
}

// SnapshotState is the backend-derivable state tree (docs/plans/PLAN.md §4.4, v1 subset).
type SnapshotState struct {
	AgentName        string               `json:"agentName"`
	AgentSlug        string               `json:"agentSlug"`
	Workspace        WorkspaceInfo        `json:"workspace"`
	Agent            AgentState           `json:"agent"`
	Content          *ContentDoc          `json:"content"`
	ContentLibrary   []ContentEntry       `json:"contentLibrary,omitempty"`
	PendingApprovals []ApprovalRequest    `json:"pendingApprovals"`
	Settings         ConfigurationPayload `json:"settings"`
	SettingsYAML     string               `json:"-"` // deprecated; never serialized
	ThinkingLevel    string               `json:"thinkingLevel,omitempty"`
	// Update is the update-feature slice (issue #102): ALWAYS present
	// (no omitempty) — defaults to {available:false, currentVersion:<stamped>}
	// until a check runs. Seeded at NewEngine from the shared cache-read
	// path; carried wholesale by snapshot(); NOT reset by resetAgent.
	Update UpdateCheckResult `json:"update"`
}

// ---------------------------------------------------------------------------
// Stream payloads
// ---------------------------------------------------------------------------

// TokenPayload carries the CUMULATIVE text of the in-flight assistant
// message (see package doc).
type TokenPayload struct {
	MessageID string `json:"messageId"`
	Text      string `json:"text"`
}

type ToolOutputPayload struct {
	ToolCallID string `json:"toolCallId"`
	Text       string `json:"text"` // cumulative partial output
}

// ThinkingPayload carries the CUMULATIVE reasoning content of the in-flight
// assistant message (parallel to TokenPayload for text).

type ThinkingPayload struct {
	MessageID string `json:"messageId"`
	Text      string `json:"text"` // cumulative reasoning text
}

// ThinkingCompletedPayload is emitted when a thinking block ends, reporting
// how long the reasoning took so the UI can render "Thought for X seconds".

type ThinkingCompletedPayload struct {
	MessageID  string `json:"messageId"`
	DurationMs int64  `json:"durationMs"`
}

// ---------------------------------------------------------------------------
// Misc event payloads
// ---------------------------------------------------------------------------

type AgentFailedPayload struct {
	Error   string `json:"error"`   // stable code, e.g. "pi_internal_error"
	Message string `json:"message"` // human-readable
}

type NotificationPayload struct {
	Level   string `json:"level"` // "info" | "warning" | "error"
	Message string `json:"message"`
}

// CompactionPayload describes a context-compaction lifecycle transition. It is
// emitted (instead of an info notification) so the UI can render a rail
// indicator rather than a corner toast. The summarization itself lives in the
// sidecar; only the display signal is produced here.
type CompactionPayload struct {
	Phase   string `json:"phase"`             // "compacting" | "compacted"
	Summary string `json:"summary,omitempty"` // summary of the compacted context (compacted only)
}

type WindowStatePayload struct {
	Fullscreen bool `json:"fullscreen"`
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// ParseCommand decodes a serialized command envelope.
func ParseCommand(raw []byte) (Command, error) {
	var c Command
	if err := json.Unmarshal(raw, &c); err != nil {
		return c, fmt.Errorf("invalid command envelope: %w", err)
	}
	if c.Type != "command" || c.ID == "" || c.Name == "" {
		return c, fmt.Errorf("malformed command envelope (type/id/name)")
	}
	return c, nil
}

// OKResponse / ErrResponse build command_response envelopes.
func OKResponse(commandID string, payload any) CommandResponse {
	return CommandResponse{Type: "command_response", CommandID: commandID, OK: true, Payload: payload}
}

func ErrResponse(commandID, code, message string) CommandResponse {
	return CommandResponse{
		Type:      "command_response",
		CommandID: commandID,
		OK:        false,
		Error:     &ErrorInfo{Code: code, Message: message},
	}
}
