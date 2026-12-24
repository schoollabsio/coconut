package protocol

import (
	"encoding/json"
	"testing"
)

// These tests pin the WIRE CONTRACT of the protocol envelopes: the exact
// JSON field names, the omitempty semantics, and the envelope helpers.
// The frontend mirrors these types by hand in frontend/src/protocol.ts,
// so any change here that is not mirrored there silently breaks the
// contract — these assertions are the guard rail (see issue #119).

// mustMarshal fails the test if marshaling fails (envelope fields are plain
// values, so this should never happen; a failure means a bad tag edit).
func mustMarshal(t *testing.T, v any) map[string]any {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("json.Marshal(%T) failed: %v", v, err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("json.Unmarshal of marshaled %T failed: %v", v, err)
	}
	return m
}

// ---------------------------------------------------------------------------
// ParseCommand
// ---------------------------------------------------------------------------

func TestParseCommandValid(t *testing.T) {
	raw := `{"type":"command","id":"cmd_1","name":"agent.rename","payload":{"name":"New Name"}}`
	cmd, err := ParseCommand([]byte(raw))
	if err != nil {
		t.Fatalf("ParseCommand(valid) error = %v, want nil", err)
	}
	if cmd.Type != "command" || cmd.ID != "cmd_1" || cmd.Name != "agent.rename" {
		t.Errorf("ParseCommand(valid) = %+v, want type=command id=cmd_1 name=agent.rename", cmd)
	}
	var payload AgentRenamePayload
	if err := json.Unmarshal(cmd.Payload, &payload); err != nil {
		t.Fatalf("payload unmarshal failed: %v", err)
	}
	if payload.Name != "New Name" {
		t.Errorf("payload.Name = %q, want %q", payload.Name, "New Name")
	}
}

func TestParseCommandValidWithoutPayload(t *testing.T) {
	// payload is omitempty on the way out; a request without one must parse.
	raw := `{"type":"command","id":"cmd_2","name":"agent.list"}`
	cmd, err := ParseCommand([]byte(raw))
	if err != nil {
		t.Fatalf("ParseCommand(no payload) error = %v, want nil", err)
	}
	if len(cmd.Payload) != 0 {
		t.Errorf("ParseCommand(no payload) payload = %s, want empty", cmd.Payload)
	}
}

func TestParseCommandMalformed(t *testing.T) {
	cases := map[string]string{
		"not json":         `not json`,
		"truncated":        `{"type":"command","id":`,
		"wrong top level":  `["type","command"]`,
		"wrong type field": `{"type":"COMMAND","id":"cmd_1","name":"agent.list"}`,
		"missing id":       `{"type":"command","name":"agent.list"}`,
		"empty id":         `{"type":"command","id":"","name":"agent.list"}`,
		"missing name":     `{"type":"command","id":"cmd_1"}`,
		"empty name":       `{"type":"command","id":"cmd_1","name":""}`,
		"empty object":     `{}`,
	}
	for name, raw := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := ParseCommand([]byte(raw)); err == nil {
				t.Errorf("ParseCommand(%s) error = nil, want error", raw)
			}
		})
	}
}

func TestParseCommandRoundTrip(t *testing.T) {
	// A Command produced by OKResponse-style marshaling must survive a
	// marshal -> ParseCommand round trip (the frontend->backend path).
	orig := Command{Type: "command", ID: "cmd_9", Name: CmdAgentRename, Payload: json.RawMessage(`{"name":"x"}`)}
	raw, err := json.Marshal(orig)
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}
	got, err := ParseCommand(raw)
	if err != nil {
		t.Fatalf("ParseCommand(round trip) error = %v, want nil", err)
	}
	if got.Type != orig.Type || got.ID != orig.ID || got.Name != orig.Name || string(got.Payload) != string(orig.Payload) {
		t.Errorf("round trip = %+v, want %+v", got, orig)
	}
}

// ---------------------------------------------------------------------------
// OKResponse / ErrResponse
// ---------------------------------------------------------------------------

func TestOKResponseShape(t *testing.T) {
	resp := OKResponse("cmd_1", map[string]string{"version": "1.2.3"})
	if resp.Type != "command_response" {
		t.Errorf("Type = %q, want %q", resp.Type, "command_response")
	}
	if resp.CommandID != "cmd_1" {
		t.Errorf("CommandID = %q, want %q", resp.CommandID, "cmd_1")
	}
	if !resp.OK {
		t.Error("OK = false, want true")
	}
	if resp.Error != nil {
		t.Errorf("Error = %+v, want nil", resp.Error)
	}

	// Wire shape: exact keys after a JSON round trip.
	m := mustMarshal(t, resp)
	if len(m) != 4 {
		t.Errorf("wire keys = %v, want exactly type/commandId/ok/payload", m)
	}
	for _, key := range []string{"type", "commandId", "ok", "payload"} {
		if _, ok := m[key]; !ok {
			t.Errorf("wire JSON missing key %q (keys: %v)", key, m)
		}
	}
	if m["payload"].(map[string]any)["version"] != "1.2.3" {
		t.Errorf("payload = %v, want version 1.2.3", m["payload"])
	}
}

func TestOKResponseNilPayloadOmitted(t *testing.T) {
	// payload is `json:"payload,omitempty"`: a nil payload must not appear
	// on the wire (the frontend checks `payload` presence).
	raw, err := json.Marshal(OKResponse("cmd_2", nil))
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}
	m := mustMarshal(t, OKResponse("cmd_2", nil))
	if _, present := m["payload"]; present {
		t.Errorf("nil payload present on the wire: %s", raw)
	}
	if len(m) != 3 {
		t.Errorf("wire keys = %v, want exactly type/commandId/ok", m)
	}
}

func TestErrResponseShape(t *testing.T) {
	resp := ErrResponse("cmd_3", "agent_not_found", "no such agent")
	if resp.Type != "command_response" {
		t.Errorf("Type = %q, want %q", resp.Type, "command_response")
	}
	if resp.CommandID != "cmd_3" {
		t.Errorf("CommandID = %q, want %q", resp.CommandID, "cmd_3")
	}
	if resp.OK {
		t.Error("OK = true, want false")
	}
	if resp.Error == nil || resp.Error.Code != "agent_not_found" || resp.Error.Message != "no such agent" {
		t.Fatalf("Error = %+v, want {agent_not_found no such agent}", resp.Error)
	}

	// Wire shape: error present, payload omitted (nil, omitempty).
	m := mustMarshal(t, resp)
	if len(m) != 4 {
		t.Errorf("wire keys = %v, want exactly type/commandId/ok/error", m)
	}
	if _, present := m["payload"]; present {
		t.Errorf("error response carries a payload key: %v", m)
	}
	errObj, ok := m["error"].(map[string]any)
	if !ok {
		t.Fatalf("error = %v, want object", m["error"])
	}
	if errObj["code"] != "agent_not_found" || errObj["message"] != "no such agent" {
		t.Errorf("error = %v, want code/message pinned", errObj)
	}
}

func TestCommandResponseRoundTrip(t *testing.T) {
	// Both helpers must survive a marshal -> unmarshal round trip with the
	// typed envelope (the frontend's CommandResponse path).
	for _, resp := range []CommandResponse{
		OKResponse("cmd_a", []int{1, 2}),
		ErrResponse("cmd_b", "code", "message"),
	} {
		raw, err := json.Marshal(resp)
		if err != nil {
			t.Fatalf("marshal failed: %v", err)
		}
		var got CommandResponse
		if err := json.Unmarshal(raw, &got); err != nil {
			t.Fatalf("unmarshal failed: %v", err)
		}
		if got.Type != resp.Type || got.CommandID != resp.CommandID || got.OK != resp.OK {
			t.Errorf("round trip = %+v, want %+v", got, resp)
		}
		if resp.OK && got.Payload == nil {
			t.Errorf("round trip lost payload: %+v", got)
		}
		if !resp.OK {
			if got.Error == nil || got.Error.Code != resp.Error.Code || got.Error.Message != resp.Error.Message {
				t.Errorf("round trip lost error: %+v", got)
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Envelope JSON tags
// ---------------------------------------------------------------------------

func TestCommandJSONTags(t *testing.T) {
	m := mustMarshal(t, Command{Type: "command", ID: "c1", Name: "agent.list"})
	if _, present := m["payload"]; present {
		t.Errorf("empty payload present on the wire (omitempty): %v", m)
	}
	if len(m) != 3 {
		t.Errorf("Command wire keys = %v, want exactly type/id/name", m)
	}

	// camelCase + exact names (frontend mirror relies on them).
	m = mustMarshal(t, Command{Type: "command", ID: "c1", Name: "agent.open", Payload: json.RawMessage(`{}`)})
	for _, key := range []string{"type", "id", "name", "payload"} {
		if _, ok := m[key]; !ok {
			t.Errorf("Command wire missing key %q (keys: %v)", key, m)
		}
	}
}

func TestEventJSONTags(t *testing.T) {
	m := mustMarshal(t, Event{
		Type:      "event",
		Seq:       42,
		Name:      EvAgentStarted,
		Timestamp: 1700000000000,
		Payload:   TokenPayload{MessageID: "m1", Text: "hi"},
	})
	// No correlationId -> omitempty must drop it.
	if _, present := m["correlationId"]; present {
		t.Errorf("empty correlationId present on the wire (omitempty): %v", m)
	}
	if m["seq"].(float64) != 42 || m["timestamp"].(float64) != 1700000000000 {
		t.Errorf("seq/timestamp = %v/%v, want 42/1.7e12", m["seq"], m["timestamp"])
	}
	payload, ok := m["payload"].(map[string]any)
	if !ok || payload["messageId"] != "m1" || payload["text"] != "hi" {
		t.Errorf("payload = %v, want {messageId m1 text hi}", m["payload"])
	}

	// With correlationId set, it must appear under the exact camelCase key.
	m = mustMarshal(t, Event{Type: "event", Seq: 1, Name: EvWorkspaceChanged, Timestamp: 1, CorrelationID: "corr-1"})
	if m["correlationId"] != "corr-1" {
		t.Errorf("correlationId = %v, want corr-1", m["correlationId"])
	}
}

func TestStreamJSONTags(t *testing.T) {
	// Stream is unsequenced: no seq field on the wire.
	m := mustMarshal(t, Stream{Type: "stream", Name: StreamAgentToken, Payload: TokenPayload{MessageID: "m1", Text: "abc"}})
	if _, present := m["seq"]; present {
		t.Errorf("stream carries a seq field: %v", m)
	}
	if len(m) != 3 {
		t.Errorf("Stream wire keys = %v, want exactly type/name/payload", m)
	}
}

func TestErrorMessageJSONTags(t *testing.T) {
	m := mustMarshal(t, ErrorMessage{Type: "error", Code: "sidecar_lost", Message: "gone"})
	if len(m) != 3 {
		t.Errorf("ErrorMessage wire keys = %v, want exactly type/code/message", m)
	}
	if m["type"] != "error" || m["code"] != "sidecar_lost" || m["message"] != "gone" {
		t.Errorf("ErrorMessage = %v, want pinned values", m)
	}
}

// ---------------------------------------------------------------------------
// NeedApproval
// ---------------------------------------------------------------------------

func TestNeedApproval(t *testing.T) {
	// Gated tools: approval required before the sidecar runs them.
	for _, tool := range []string{"bash", "run", "propose_edit"} {
		if !NeedApproval(tool) {
			t.Errorf("NeedApproval(%q) = false, want true", tool)
		}
	}
	// Read-only / informational tools: no approval.
	for _, tool := range []string{"read", "show_content", "diagnostics", "", "Bash", "Run"} {
		if NeedApproval(tool) {
			t.Errorf("NeedApproval(%q) = true, want false", tool)
		}
	}
}

// ---------------------------------------------------------------------------
// Snapshot shape
// ---------------------------------------------------------------------------

func TestSnapshotShapeAndRoundTrip(t *testing.T) {
	snap := Snapshot{
		Type: "snapshot",
		Seq:  7,
		State: SnapshotState{
			AgentName: "Agent",
			AgentSlug: "agent",
			Workspace: WorkspaceInfo{Path: "/ws", Name: "ws"},
			Agent:     AgentState{Status: StatusIdle, Messages: []ChatMessage{}, ToolCalls: []ToolCall{}},
			Content:   nil,
			ContentLibrary: []ContentEntry{
				{Name: "report.md", Format: "markdown", SizeBytes: 10, UpdatedAt: 20},
			},
			PendingApprovals: []ApprovalRequest{
				{ID: "a1", Kind: ApprovalKindBash, Title: "ls", Command: "ls", ToolCallID: "t1"},
			},
			Settings:      ConfigurationPayload{Model: "x"},
			ThinkingLevel: "medium",
		},
	}

	raw, err := json.Marshal(snap)
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}

	// Top-level wire shape.
	var top map[string]any
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("unmarshal failed: %v", err)
	}
	if top["type"] != "snapshot" {
		t.Errorf("type = %v, want snapshot", top["type"])
	}
	if top["seq"].(float64) != 7 {
		t.Errorf("seq = %v, want 7", top["seq"])
	}
	if len(top) != 3 {
		t.Errorf("Snapshot wire keys = %v, want exactly type/seq/state", top)
	}

	// State subtree key names (the frontend's SnapshotState mirror).
	state := top["state"].(map[string]any)
	for _, key := range []string{"agentName", "agentSlug", "workspace", "agent", "content", "pendingApprovals", "settings"} {
		if _, ok := state[key]; !ok {
			t.Errorf("state missing key %q (keys: %v)", key, state)
		}
	}
	// omitempty fields appear only when set.
	if _, ok := state["contentLibrary"]; !ok {
		t.Error("state.contentLibrary missing although set")
	}
	if state["thinkingLevel"] != "medium" {
		t.Errorf("state.thinkingLevel = %v, want medium", state["thinkingLevel"])
	}
	// content is a plain pointer field (no omitempty): nil marshals as null.
	if v, ok := state["content"]; !ok || v != nil {
		t.Errorf("state.content = %v (present=%v), want present and null", v, ok)
	}

	// Full typed round trip.
	var got Snapshot
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("typed round trip unmarshal failed: %v", err)
	}
	if got.Seq != snap.Seq {
		t.Errorf("round trip seq = %d, want %d", got.Seq, snap.Seq)
	}
	if got.State.AgentName != "Agent" || got.State.AgentSlug != "agent" || got.State.Settings.Model != "x" {
		t.Errorf("round trip state = %+v, want AgentName/AgentSlug/Settings.Model pinned", got.State)
	}
	if got.State.Content != nil {
		t.Errorf("round trip content = %+v, want nil", got.State.Content)
	}
	if len(got.State.PendingApprovals) != 1 || got.State.PendingApprovals[0].ID != "a1" || got.State.PendingApprovals[0].ToolCallID != "t1" {
		t.Errorf("round trip pendingApprovals = %+v, want [a1 toolCallId=t1]", got.State.PendingApprovals)
	}
	if len(got.State.ContentLibrary) != 1 || got.State.ContentLibrary[0].Name != "report.md" {
		t.Errorf("round trip contentLibrary = %+v, want [report.md]", got.State.ContentLibrary)
	}
}

func TestSnapshotStateOmitEmpty(t *testing.T) {
	// Empty omitempty fields must be absent from the wire.
	state := SnapshotState{
		AgentName:        "A",
		AgentSlug:        "a",
		Workspace:        WorkspaceInfo{Path: "/p", Name: "p"},
		Agent:            AgentState{Status: "idle"},
		PendingApprovals: []ApprovalRequest{},
	}
	m := mustMarshal(t, Snapshot{Type: "snapshot", Seq: 1, State: state})
	s := m["state"].(map[string]any)
	for _, key := range []string{"contentLibrary", "thinkingLevel"} {
		if _, present := s[key]; present {
			t.Errorf("state.%s present on the wire (omitempty): %v", key, s[key])
		}
	}
	// workspace.homeDir is omitempty.
	ws := s["workspace"].(map[string]any)
	if _, present := ws["homeDir"]; present {
		t.Errorf("workspace.homeDir present on the wire (omitempty): %v", ws)
	}
}

// Approval decisions: the approve-only UX vocabulary.
func TestApprovalDecisionConstants(t *testing.T) {
	if DecisionAllow != "allow" || DecisionDismiss != "dismiss" {
		t.Errorf("decisions = %q/%q, want allow/dismiss", DecisionAllow, DecisionDismiss)
	}
}
