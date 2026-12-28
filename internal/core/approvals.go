package core

import (
	"encoding/json"

	"github.com/jschool/coconut/internal/protocol"
)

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
	case "coconut://set_agent_env":
		e.bridgeSetAgentEnv(req)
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

// bridgeSetAgentEnv turns the extension's set_agent_env confirmation into an
// approval card (issue #213). The agent env file is app-managed in the config
// dir, OUTSIDE the workspace, and is written by the extension only after the
// user approves. The card reuses the propose_edit rendering (kind + path +
// diff — the frontend's edit view, so no frontend change is needed): the user
// sees the exact content change before it is applied. No Command is set.
func (e *Engine) bridgeSetAgentEnv(req extUIRequest) {
	var payload struct {
		ToolCallID string   `json:"toolCallId"`
		Path       string   `json:"path"`
		Content    string   `json:"content"`
		What       string   `json:"what"`
		Why        string   `json:"why"`
		Steps      []string `json:"steps"`
	}
	if err := json.Unmarshal([]byte(req.Message), &payload); err != nil {
		e.sendPiRaw(map[string]any{"type": "extension_ui_response", "id": req.ID, "cancelled": true})
		e.notify("error", "malformed agent-env approval request")
		return
	}
	// Defense in depth: the extension refuses workspace-resolvable env paths
	// before it ever sends this request, but the backend double-checks so a
	// regressed extension cannot silently surface a workspace file as an
	// app-managed env change.
	if e.isInsideWorkspace(e.canonicalWorkspacePath(payload.Path)) {
		e.sendPiRaw(map[string]any{"type": "extension_ui_response", "id": req.ID, "cancelled": true})
		e.notify("warning", "set_agent_env refused: the agent env path resolves inside the workspace")
		return
	}
	diff := buildUnifiedDiff(payload.Path, e.readCanonicalFile(payload.Path), payload.Content)
	e.state.toolCounter++
	approval := protocol.ApprovalRequest{
		ID:         "ap-" + itoa(e.state.toolCounter),
		Kind:       protocol.ApprovalKindProposeEdit,
		Title:      "Update agent env",
		ToolCallID: payload.ToolCallID,
		Path:       payload.Path,
		What:       payload.What,
		Why:        payload.Why,
		Steps:      payload.Steps,
		Diff:       diff,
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
	e.setStatus(protocol.StatusAwaitingApprovalLegacy, "")
	e.emitEvent(protocol.EvApprovalRequested, approval, "")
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
