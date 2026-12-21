package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/jschool/coconut/internal/piadapter"
	"github.com/jschool/coconut/internal/protocol"
)

// normalizePiEvent translates one raw pi event into domain mutations
// plus backend emissions (docs/plans/PLAN.md §3.2.3). Actor-only.
func (e *Engine) normalizePiEvent(ev piadapter.Event) {
	switch ev.Type {

	case "agent_start":
		e.setStatus(protocol.StatusThinking, "")
		e.emitEvent(protocol.EvAgentStarted, nil, "")

	case "message_start":
		e.state.beginStream()

	case "message_update":
		var m struct {
			AssistantMessageEvent struct {
				Type  string `json:"type"`
				Delta string `json:"delta"`
			} `json:"assistantMessageEvent"`
		}
		if err := json.Unmarshal(ev.Raw, &m); err != nil {
			return
		}
		switch m.AssistantMessageEvent.Type {
		case "text_delta":
			// If thinking is still active (the provider didn't emit
			// thinking_end), finalize it now that text has begun.
			if e.state.thinking {
				e.finalizeThinkingLocked()
			}
			if !e.state.streaming {
				e.state.beginStream()
			}
			e.state.streamText += m.AssistantMessageEvent.Delta
			if e.state.agentStatus != protocol.StatusAwaitingApproval {
				e.setStatus(protocol.StatusStreaming, "")
			}
			e.emitStream(protocol.StreamAgentToken, protocol.TokenPayload{
				MessageID: e.state.streamMsgID,
				Text:      e.state.streamText,
			})
		case "thinking_delta":
			if !e.state.streaming {
				e.state.beginStream()
			}
			if !e.state.thinking {
				e.state.thinking = true
				e.state.thinkStart = time.Now()
			}
			e.state.thinkText += m.AssistantMessageEvent.Delta
			e.emitStream(protocol.StreamAgentThinking, protocol.ThinkingPayload{
				MessageID: e.state.streamMsgID,
				Text:      e.state.thinkText,
			})
		case "thinking_end":
			if e.state.thinking {
				e.finalizeThinkingLocked()
			}
		default:
			// toolcall_*, text_start/text_end, etc: not surfaced in v1 UI.
		}

	case "message_end":
		var m struct {
			Message struct {
				Role    string `json:"role"`
				Content []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
			} `json:"message"`
		}
		if err := json.Unmarshal(ev.Raw, &m); err != nil {
			return
		}
		if m.Message.Role != "assistant" {
			return
		}
		var parts []string
		for _, c := range m.Message.Content {
			if c.Type == "text" && c.Text != "" {
				parts = append(parts, c.Text)
			}
		}
		// Finalize any thinking that didn't get an explicit thinking_end
		// before the message closed.
		if e.state.thinking {
			e.finalizeThinkingLocked()
		}
		msg := e.state.endStream(strings.Join(parts, "\n\n"))
		if msg.ID != "" {
			e.emitEvent(protocol.EvAgentMessage, msg, "")
		}
		if e.state.agentStatus == protocol.StatusStreaming {
			e.setStatus(protocol.StatusThinking, "")
		}

	case "tool_execution_start":
		var m struct {
			ToolCallID string         `json:"toolCallId"`
			ToolName   string         `json:"toolName"`
			Args       map[string]any `json:"args"`
		}
		if err := json.Unmarshal(ev.Raw, &m); err != nil || m.ToolCallID == "" {
			return
		}
		info := toolStartInfo{ToolName: m.ToolName, Args: m.Args}
		if p, ok := m.Args["path"].(string); ok {
			info.Path = p
		}
		if c, ok := m.Args["command"].(string); ok {
			info.Command = c
		}
		if c, ok := m.Args["content"].(string); ok {
			info.Content = c
		}
		if f, ok := m.Args["file"].(string); ok {
			info.File = f
		}
		if f, ok := m.Args["format"].(string); ok {
			info.Format = f
		}
		if w, ok := m.Args["what"].(string); ok {
			info.What = w
		}
		if w, ok := m.Args["why"].(string); ok {
			info.Why = w
		}
		if raw, ok := m.Args["steps"].([]any); ok {
			steps := make([]string, 0, len(raw))
			for _, item := range raw {
				if s, ok := item.(string); ok && s != "" {
					steps = append(steps, s)
				}
			}
			info.Steps = steps
		}
		groupLabel := ""
		if gl, ok := m.Args["groupLabel"].(string); ok {
			groupLabel = gl
		}
		e.state.toolArgs[m.ToolCallID] = info

		call := protocol.ToolCall{
			ID:         m.ToolCallID,
			Seq:        e.state.nextTimelineSeq(),
			Tool:       m.ToolName,
			Label:      toolLabel(m.ToolName, info),
			Path:       info.Path,
			What:       info.What,
			Why:        info.Why,
			Steps:      info.Steps,
			Command:    info.Command,
			Status:     protocol.ToolRunning,
			GroupLabel: groupLabel,
		}
		e.state.toolCalls = append(e.state.toolCalls, call)
		e.emitEvent(protocol.EvAgentToolStarted, call, "")

	case "tool_execution_update":
		var m struct {
			ToolCallID    string `json:"toolCallId"`
			PartialResult struct {
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"partialResult"`
		}
		if err := json.Unmarshal(ev.Raw, &m); err != nil || m.ToolCallID == "" {
			return
		}
		var parts []string
		for _, c := range m.PartialResult.Content {
			parts = append(parts, c.Text)
		}
		e.emitStream(protocol.StreamToolOutput, protocol.ToolOutputPayload{
			ToolCallID: m.ToolCallID,
			Text:       strings.Join(parts, ""),
		})

	case "tool_execution_end":
		var m struct {
			ToolCallID string `json:"toolCallId"`
			ToolName   string `json:"toolName"`
			IsError    bool   `json:"isError"`
			Result     struct {
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"result"`
		}
		if err := json.Unmarshal(ev.Raw, &m); err != nil || m.ToolCallID == "" {
			return
		}
		status := protocol.ToolDone
		if m.IsError {
			status = protocol.ToolError
		}
		if e.state.dismissedToolCalls[m.ToolCallID] {
			status = protocol.ToolDismissed
		}
		// Final tool output: join the result's text blocks, capped. This is the
		// authoritative text for the finished call (the stream is ephemeral).
		output := ""
		{
			var parts []string
			for _, c := range m.Result.Content {
				if c.Text != "" {
					parts = append(parts, c.Text)
				}
			}
			output = strings.Join(parts, "")
		}
		if output != "" {
			output = capToolOutput(output)
		}
		if call := e.state.findToolCall(m.ToolCallID); call != nil {
			// An approval may have superseded "running"; either way the
			// tool has now finished.
			call.Status = status
			if output != "" {
				call.Output = output
			}
		}
		// A tool call that ended can no longer be approved. If its approval
		// is still pending (abort/cancel raced the dialog), auto-dismiss it
		// so neither side keeps a zombie approval around.
		if id, ok := e.dismissApprovalForToolCallLocked(m.ToolCallID); ok {
			e.emitEvent(protocol.EvApprovalResolved, protocol.ApprovalResolvedPayload{
				ApprovalID: id,
				Decision:   protocol.DecisionDismiss,
			}, "")
		}
		e.emitEvent(protocol.EvAgentToolCompleted, map[string]any{
			"toolCallId": m.ToolCallID,
			"toolName":   m.ToolName,
			"status":     status,
		}, "")

		// show_content is the fenced content channel: promote its
		// args (captured at start) into the content doc and persist the
		// document into the agent's content library. Ungated — it
		// displays only; file mode is read-only.
		if m.ToolName == "show_content" && !m.IsError {
			if info, ok := e.state.toolArgs[m.ToolCallID]; ok {
				e.promoteShowContent(info)
			}
		}

	case "extension_ui_request":
		e.handleExtensionUIRequest(ev.Raw)

	case "agent_end":
		// agent_settled follows when the run is truly done; nothing here.

	case "thinking_level_changed":
		var m struct {
			Level string `json:"level"`
		}
		if err := json.Unmarshal(ev.Raw, &m); err != nil || m.Level == "" {
			return
		}
		e.state.thinkingLevel = m.Level
		e.emitEvent(protocol.EvAgentThinkingChanged, protocol.ThinkingChangedPayload{Level: m.Level}, "")

	case "agent_settled":
		e.setStatus(protocol.StatusIdle, "")
		e.emitEvent(protocol.EvAgentCompleted, nil, "")

	case "auto_retry_start":
		var m struct {
			Attempt      int    `json:"attempt"`
			ErrorMessage string `json:"errorMessage"`
		}
		_ = json.Unmarshal(ev.Raw, &m)
		e.notify("warning", "request failed; retrying (attempt "+itoa(m.Attempt)+")")

	case "auto_retry_end":
		var m struct {
			Success    bool   `json:"success"`
			FinalError string `json:"finalError"`
		}
		_ = json.Unmarshal(ev.Raw, &m)
		if !m.Success {
			e.setStatus(protocol.StatusError, "")
			e.emitEvent(protocol.EvAgentFailed, protocol.AgentFailedPayload{
				Error:   "pi_provider_error",
				Message: m.FinalError,
			}, "")
		}

	case "compaction_start":
		// Surface the lifecycle to the UI as a rail indicator rather than a
		// corner notification (compaction UX). No summary yet — it arrives on
		// compaction_end.
		e.emitEvent(protocol.EvCompactionChanged, protocol.CompactionPayload{Phase: "compacting"}, "")

	case "compaction_end":
		// Best-effort: forward the compaction summary (if the sidecar provides
		// one) so the "Compacted" rail can open it in the content panel. The
		// summarization itself lives in the sidecar and is out of scope here.
		var m struct {
			Summary string `json:"summary"`
		}
		_ = json.Unmarshal(ev.Raw, &m)
		e.emitEvent(protocol.EvCompactionChanged, protocol.CompactionPayload{
			Phase:   "compacted",
			Summary: m.Summary,
		}, "")

	case "extension_error":
		var m struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(ev.Raw, &m)
		e.notify("error", "extension error: "+m.Error)

	case "malformed_line", "malformed_response":
		e.notify("error", "protocol glitch from sidecar ("+ev.Type+")")

	default:
		// turn_start/turn_end, queue_update, bash_execution_update,
		// summarization_*: not surfaced in v1.
	}
}

// finalizeThinkingLocked marks the end of the current thinking block,
// computes its duration, and emits agent.thinking.completed.
func (e *Engine) finalizeThinkingLocked() {
	if !e.state.thinking {
		return
	}
	e.state.thinking = false
	ms := time.Since(e.state.thinkStart).Milliseconds()
	e.state.thinkMs = ms
	e.emitEvent(protocol.EvAgentThinkingCompleted, protocol.ThinkingCompletedPayload{
		MessageID:  e.state.streamMsgID,
		DurationMs: ms,
	}, "")
}

// setStatus emits agent.status.changed on transitions only.
func (e *Engine) setStatus(status, correlationID string) {
	if e.state.agentStatus == status {
		return
	}
	e.state.agentStatus = status
	e.emitEvent(protocol.EvAgentStatusChanged, map[string]string{"status": status}, correlationID)
}

// toolLabel builds the tool-log display line ("Read App.tsx" style).
func toolLabel(tool string, info toolStartInfo) string {
	name := map[string]string{
		"read":         "Read",
		"bash":         "Run",
		"run":          "Run",
		"edit":         "Edit",
		"write":        "Write",
		"grep":         "Grep",
		"find":         "Find",
		"ls":           "List",
		"propose_edit": "Edit",
		"show_content": "Show",
	}[tool]
	if name == "" {
		name = tool
	}
	switch {
	case info.Path != "":
		return name + " " + filepath.Base(info.Path)
	case info.Command != "":
		cmd := info.Command
		if len(cmd) > 40 {
			cmd = cmd[:40] + "…"
		}
		return name + " " + cmd
	default:
		return name
	}
}

// ---------------------------------------------------------------------------
// Extension UI bridging (coconut:// approval scheme)
// ---------------------------------------------------------------------------

type extUIRequest struct {
	Type    string   `json:"type"`
	ID      string   `json:"id"`
	Method  string   `json:"method"`
	Title   string   `json:"title"`
	Message string   `json:"message"`
	Options []string `json:"options"`
}

func (e *Engine) handleExtensionUIRequest(raw json.RawMessage) {
	var req extUIRequest
	if err := json.Unmarshal(raw, &req); err != nil || req.ID == "" {
		return
	}

	// Fire-and-forget notifications pass through as notifications.
	if req.Method == "notify" {
		var m struct {
			Message    string `json:"message"`
			NotifyType string `json:"notifyType"`
		}
		_ = json.Unmarshal(raw, &m)
		level := m.NotifyType
		if level == "" {
			level = "info"
		}
		e.notify(level, m.Message)
		return
	}

	switch req.Title {
	case "coconut://propose_edit":
		e.bridgeProposeEdit(req)
	case "coconut://run":
		e.bridgeRunApproval(req)
	default:
		// Not ours (shouldn't happen with --no-extensions): dismiss
		// dialogs so nothing hangs; ignore fire-and-forget methods.
		if isDialogMethod(req.Method) {
			e.sendPiRaw(map[string]any{"type": "extension_ui_response", "id": req.ID, "cancelled": true})
		}
	}
}

func isDialogMethod(method string) bool {
	switch method {
	case "confirm", "select", "input", "editor":
		return true
	}
	return false
}

// bridgeProposeEdit turns the extension's confirm dialog into a rich
// approval request with a backend-computed diff.
func (e *Engine) bridgeProposeEdit(req extUIRequest) {
	var payload struct {
		ToolCallID string     `json:"toolCallId"`
		Path       string     `json:"path"`
		What       string     `json:"what"`
		Why        string     `json:"why"`
		Steps      []string   `json:"steps"`
		Edits      []editPair `json:"edits"`
	}
	if err := json.Unmarshal([]byte(req.Message), &payload); err != nil {
		e.sendPiRaw(map[string]any{"type": "extension_ui_response", "id": req.ID, "cancelled": true})
		e.notify("error", "malformed propose_edit approval request")
		return
	}

	// Canonicalize the target before anything reads it (issue #151): resolve
	// against the workspace, realpath the nearest existing ancestor (symlinked
	// file or parent), append the un-existing tail. The diff, the title, and
	// ApprovalRequest.Path all carry the canonical target, so the approval
	// surface never shows a basename-only or un-resolved look-alike.
	canonical := e.canonicalWorkspacePath(payload.Path)

	// Containment (issue #151): an out-of-workspace target is never written
	// silently — the approval card shows the full canonical path, and the
	// frontend's auto-approve clock refuses to arm for it. Surface it here too,
	// so the user sees the escape the moment the approval lands.
	if !e.isInsideWorkspace(canonical) {
		e.notify("warning", "propose_edit targets a path outside the workspace: "+canonical)
	}

	// Compute the display diff by applying edits in memory.
	oldContent := e.readCanonicalFile(canonical)
	newContent, err := applyEdits(oldContent, payload.Edits)
	diff := ""
	if err != nil {
		diff = "(could not render diff: " + err.Error() + ")"
	} else {
		diff = buildUnifiedDiff(canonical, oldContent, newContent)
	}

	e.state.toolCounter++
	approval := protocol.ApprovalRequest{
		ID:         "ap-" + itoa(e.state.toolCounter),
		Kind:       protocol.ApprovalKindProposeEdit,
		Title:      "Edit " + canonical,
		ToolCallID: payload.ToolCallID,
		Path:       canonical,
		What:       payload.What,
		Why:        payload.Why,
		Steps:      payload.Steps,
		Diff:       diff,
	}
	e.registerApprovalLocked(approval, req.ID, payload.ToolCallID)
}

func (e *Engine) bridgeRunApproval(req extUIRequest) {
	var payload struct {
		ToolCallID string   `json:"toolCallId"`
		Command    string   `json:"command"`
		What       string   `json:"what"`
		Why        string   `json:"why"`
		Steps      []string `json:"steps"`
	}
	if err := json.Unmarshal([]byte(req.Message), &payload); err != nil {
		e.sendPiRaw(map[string]any{"type": "extension_ui_response", "id": req.ID, "cancelled": true})
		e.notify("error", "malformed run approval request")
		return
	}
	e.state.toolCounter++
	approval := protocol.ApprovalRequest{
		ID:         "ap-" + itoa(e.state.toolCounter),
		Kind:       protocol.ApprovalKindBash,
		Title:      "Run command?",
		ToolCallID: payload.ToolCallID,
		Command:    payload.Command,
		What:       payload.What,
		Why:        payload.Why,
		Steps:      payload.Steps,
	}
	e.registerApprovalLocked(approval, req.ID, payload.ToolCallID)
}

func (e *Engine) registerApprovalLocked(approval protocol.ApprovalRequest, piReqID, toolCallID string) {
	e.state.pendingByID[approval.ID] = pendingApproval{
		request:  approval,
		piReqID:  piReqID,
		toolCall: toolCallID,
	}
	e.state.approvals = append(e.state.approvals, approval)
	if toolCallID != "" {
		if call := e.state.findToolCall(toolCallID); call != nil {
			call.Status = protocol.ToolPendingApproval
			call.ApprovalID = approval.ID
			call.What = approval.What
			call.Steps = approval.Steps
			call.Diff = approval.Diff
			call.Command = approval.Command
		}
	}
	e.setStatus(protocol.StatusAwaitingApproval, "")
	e.emitEvent(protocol.EvApprovalRequested, approval, "")
}

// readWorkspaceFile resolves a path against the workspace and reads it.
// Missing files yield "" (creation case).
func (e *Engine) readWorkspaceFile(p string) string {
	return e.readCanonicalFile(e.canonicalWorkspacePath(p))
}

// readCanonicalFile reads an already-canonical absolute path; missing files
// yield "" (the creation case).
func (e *Engine) readCanonicalFile(full string) string {
	b, err := os.ReadFile(full)
	if err != nil {
		return ""
	}
	return string(b)
}

// workspaceRoot is the canonicalized workspace directory itself: symlink
// components resolved so containment comparisons line up with the canonical
// targets produced by canonicalWorkspacePath. Falls back to the lexical value
// when the workspace directory itself cannot be resolved (should not happen —
// the sidecar is launched inside it).
func (e *Engine) workspaceRoot() string {
	ws := e.state.workspacePath
	if ws == "" {
		return ws
	}
	if resolved, err := filepath.EvalSymlinks(ws); err == nil {
		return resolved
	}
	return ws
}

// canonicalWorkspacePath resolves a propose_edit target to its canonical
// absolute form (issue #151): relative paths resolve against the workspace,
// then every symlink component is followed — including dangling ones — and
// the un-existing tail is appended verbatim, so an absolute path outside the
// workspace, a `..`-escaping relative path, a symlinked file, a symlinked
// parent dir, and a dangling symlink all canonicalize to the file that would
// really be written. This is the approval surface's single source of truth
// for the target: the diff, the title, and ApprovalRequest.Path all use it.
func (e *Engine) canonicalWorkspacePath(p string) string {
	full := p
	if !filepath.IsAbs(full) {
		full = filepath.Join(e.state.workspacePath, p)
	}
	return canonicalizeSymlinks(full)
}

// maxSymlinkHops caps the symlink hops canonicalizeSymlinks will follow. Real
// link chains are shallow; the cap only terminates pathological input (a link
// loop). A write through such a path fails on the host's own ELOOP guard
// anyway, so falling back to the lexical spelling cannot create a file.
const maxSymlinkHops = 255

// canonicalizeSymlinks resolves an absolute path to where a write to it would
// really land, following every symlink component — INCLUDING dangling ones.
//
// filepath.EvalSymlinks alone is not enough: a dangling symlink (whose target
// does not exist yet) makes it fail, and a naive walk-up-to-the-nearest-
// existing-ancestor keeps the link's benign in-workspace spelling, so the
// write then follows the dangling link and creates the file OUTSIDE the
// workspace while containment saw "inside". So when resolution fails but the
// entry itself is a symlink (lstat succeeds), the link target is followed
// regardless of whether it exists — a write through a dangling symlink
// CREATES the target file whenever its parent directory exists — and the
// missing tail is re-appended on top.
//
// If a component cannot be resolved at all (symlink loop, unreadable link, a
// race that removes an entry mid-walk), the lexical path is kept: the write
// then fails on the host on exactly the component that could not be resolved,
// so it cannot silently create a file somewhere else.
func canonicalizeSymlinks(abs string) string {
	var tail []string // un-existing trailing components, re-appended verbatim
	cur := abs
	for hops := 0; ; {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			if len(tail) == 0 {
				return resolved
			}
			return filepath.Join(append([]string{resolved}, tail...)...)
		}
		if fi, lerr := os.Lstat(cur); lerr == nil && fi.Mode()&os.ModeSymlink != 0 {
			if hops >= maxSymlinkHops {
				// Pathological chain (a link loop): stop and keep the original
				// lexical spelling. The write fails on the host's own ELOOP guard,
				// so nothing can be created through it.
				return abs
			}
			// `cur` is a symlink whose resolution failed — its target is dangling
			// (or has missing components). Follow the link anyway: that is where
			// the write would go.
			if tgt, rerr := os.Readlink(cur); rerr == nil {
				hops++
				if filepath.IsAbs(tgt) {
					cur = tgt
				} else {
					cur = filepath.Join(filepath.Dir(cur), tgt)
				}
				continue
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			// Reached the filesystem root without a resolvable ancestor; keep the
			// lexically resolved path.
			return abs
		}
		tail = append([]string{filepath.Base(cur)}, tail...)
		cur = parent
	}
}

// isInsideWorkspace reports whether an already-canonical path is the workspace
// itself or lies inside it. String containment only — callers canonicalize
// first, so no `..` or symlink spelling survives.
func (e *Engine) isInsideWorkspace(canonical string) bool {
	ws := e.workspaceRoot()
	if canonical == ws {
		return true
	}
	return strings.HasPrefix(canonical, ws+string(os.PathSeparator))
}

// showContentMaxBytes caps file-mode renders (the panel displays the whole
// document; the extension enforces the same limit).
const showContentMaxBytes = 4 << 20

// maxToolOutputBytes caps final tool output stored on the call (display and
// snapshots stay bounded); an honest truncation note marks the cut.
const maxToolOutputBytes = 32 * 1024

// capToolOutput truncates a final tool output text, appending a note when cut.
func capToolOutput(out string) string {
	if len(out) <= maxToolOutputBytes {
		return out
	}
	return out[:maxToolOutputBytes] + "\n… [output truncated]"
}

// promoteShowContent turns a completed show_content call into the panel's
// content doc and persists it into the agent's content library. Actor-only.
//
// Mode A (path+content): the composed document comes from the tool args.
// Mode B (file): the backend reads the file off disk itself, so the file's
// contents never pass through the model's context; a snapshot copy lands in
// the library (deduped by name). Relative paths resolve against the
// workspace (pi's session cwd).
//
// Display is ungated by design and stays best-effort: even when the library
// write is refused (#148 containment guard), the document still renders.
// The guard is what the write is NOT allowed to lose: with a symlinked
// content dir (or any ancestor component) nothing is written or read
// outside the workspace, and the refusal is surfaced as an error.
func (e *Engine) promoteShowContent(info toolStartInfo) {
	format := contentFormat(info.Format)
	if info.File != "" {
		path := info.File
		if !filepath.IsAbs(path) {
			path = filepath.Join(e.state.workspacePath, path)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			e.notify("error", "show_content: cannot read "+info.File)
			return
		}
		if len(data) > showContentMaxBytes {
			e.notify("error", "show_content: "+info.File+" is too large to display")
			return
		}
		// Containment guard (#148) BEFORE any library filesystem access:
		// the dedupe scan reads and the snapshot write persist both go
		// through the verified content-dir descriptor, so neither can
		// touch a symlink target outside the workspace.
		root, err := e.openContentLibraryRootLocked()
		name := contentEntryName(info.File, format)
		if err != nil {
			e.notify("error", "content library: "+err.Error())
			// Rescan too, for consistency with the write-error path below:
			// the panel list should reflect disk state on either failure.
			e.rescanContentLibraryLocked()
			e.renderShowContentDoc(name, string(data), contentFormatForName(name), info.File)
			return
		}
		name = dedupeContentName(root, name, data)
		if err := writeContentEntryLocked(root, name, string(data)); err != nil {
			e.notify("error", "content library: "+err.Error())
		}
		root.Close()
		e.rescanContentLibraryLocked()
		e.renderShowContentDoc(name, string(data), contentFormatForName(name), info.File)
		return
	}
	if info.Path != "" {
		name := contentEntryName(info.Path, format)
		e.persistContentLocked(name, info.Content)
		e.rescanContentLibraryLocked()
		e.renderShowContentDoc(name, info.Content, format, "")
	}
}

// renderShowContentDoc stores the in-memory content doc and emits
// content.updated. Best-effort display tail of promoteShowContent: runs
// whether or not the library write succeeded (the write is best-effort by
// design; the display is the channel's whole point). Actor-only.
func (e *Engine) renderShowContentDoc(name, content, format, sourcePath string) {
	doc := &protocol.ContentDoc{Path: name, Content: content, Format: format, UpdatedAt: nowMs()}
	if sourcePath != "" {
		doc.SourcePath = sourcePath
	}
	e.state.content = doc
	e.emitEvent(protocol.EvContentUpdated, doc, "")
}

// contentFormat returns the display format, defaulting to "markdown"
// when the agent didn't specify one.
func contentFormat(f string) string {
	if f == "html" {
		return "html"
	}
	return "markdown"
}

// dismissApprovalForToolCallLocked removes a pending approval bound to a
// finished tool call. Returns the approval id if one was dismissed.
// Actor-only.
func (e *Engine) dismissApprovalForToolCallLocked(toolCallID string) (string, bool) {
	if toolCallID == "" {
		return "", false
	}
	for id, pend := range e.state.pendingByID {
		if pend.toolCall != toolCallID {
			continue
		}
		delete(e.state.pendingByID, id)
		for i, a := range e.state.approvals {
			if a.ID == id {
				e.state.approvals = append(e.state.approvals[:i], e.state.approvals[i+1:]...)
				break
			}
		}
		return id, true
	}
	return "", false
}
