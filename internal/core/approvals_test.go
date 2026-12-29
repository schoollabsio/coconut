package core

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/jschool/coconut/internal/protocol"
	"github.com/jschool/coconut/internal/wire"
)

// ---------------------------------------------------------------------------
// Approval-bridge scaffolding tests (issue #267).
//
// The three coconut:// titles share one payload type, one parse/fail-fast
// helper, one pi-response builder, and one registration path. These tests pin
// the behavior that must not drift: the approval card each title produces, the
// extension_ui_response messages the sidecar receives, the id counter, and the
// notification wording on every failure path.
// ---------------------------------------------------------------------------

var (
	_ SidecarClient = (*recordingSidecar)(nil)
)

// recordingSidecar is an in-process SidecarClient that keeps every
// extension_ui_response the engine sends, so a test can assert the wire
// format byte-for-byte.
type recordingSidecar struct {
	mu   sync.Mutex
	sent []map[string]any

	events chan wire.Event
	exited chan struct{}
}

func newRecordingSidecar() *recordingSidecar {
	return &recordingSidecar{
		events: make(chan wire.Event, 16),
		exited: make(chan struct{}),
	}
}

func (s *recordingSidecar) Command(_ context.Context, _ string, _ map[string]any) (wire.SidecarResponse, error) {
	return wire.SidecarResponse{Success: true, Data: []byte("{}")}, nil
}

func (s *recordingSidecar) Send(obj map[string]any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sent = append(s.sent, obj)
	return nil
}

func (s *recordingSidecar) Events() <-chan wire.Event { return s.events }
func (s *recordingSidecar) Exited() <-chan struct{}   { return s.exited }
func (s *recordingSidecar) ExitErr() error            { return nil }
func (s *recordingSidecar) Close() error              { return nil }
func (s *recordingSidecar) WaitForExit(time.Duration) bool {
	select {
	case <-s.exited:
		return true
	case <-time.After(time.Millisecond):
		return false
	}
}

// sentMessages returns the JSON the sidecar would have read for every
// response sent so far, in order.
func (s *recordingSidecar) sentMessages() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, 0, len(s.sent))
	for _, msg := range s.sent {
		b, _ := json.Marshal(msg)
		out = append(out, string(b))
	}
	return out
}

// bridgeFixture is an engine wired to a recording sidecar.
type bridgeFixture struct {
	engine  *Engine
	pi      *recordingSidecar
	collect *envelopeCollector
}

func newBridgeFixture(t *testing.T, workspace string) *bridgeFixture {
	t.Helper()
	collect := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collect.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = workspace
	pi := newRecordingSidecar()
	engine.pi = pi
	engine.piUp = true
	return &bridgeFixture{engine: engine, pi: pi, collect: collect}
}

// dialogEvent builds one extension_ui_request event: a confirm dialog with the
// given title, and the payload string the extension would have sent.
func dialogEvent(id, title, message string) string {
	titleJSON, _ := json.Marshal(title)
	msgJSON, _ := json.Marshal(message)
	return `{"type":"extension_ui_request","id":` + jsonMustQuote(id) +
		`,"method":"confirm","title":` + string(titleJSON) + `,"message":` + string(msgJSON) + `}`
}

func jsonMustQuote(s string) string {
	q, _ := json.Marshal(s)
	return string(q)
}

// startToolCall registers the tool call the approval is attached to, the way
// a real run does before the confirmation dialog opens.
func (f *bridgeFixture) startToolCall(t *testing.T, toolCallID, tool, args string) {
	t.Helper()
	feedNorm(f.engine, "tool_execution_start",
		`{"toolCallId":"`+toolCallID+`","toolName":"`+tool+`","args":`+args+`}`)
}

// notifications returns every notification the engine emitted, in order.
func (f *bridgeFixture) notifications(t *testing.T) []protocol.NotificationPayload {
	t.Helper()
	f.collect.mu.Lock()
	raws := append([]json.RawMessage(nil), f.collect.envs...)
	f.collect.mu.Unlock()

	notes := []protocol.NotificationPayload{}
	for _, raw := range raws {
		var head struct {
			Type    string          `json:"type"`
			Name    string          `json:"name"`
			Payload json.RawMessage `json:"payload"`
		}
		if err := json.Unmarshal(raw, &head); err != nil || head.Name != protocol.EvNotification {
			continue
		}
		var note protocol.NotificationPayload
		if err := json.Unmarshal(head.Payload, &note); err != nil {
			t.Fatal(err)
		}
		notes = append(notes, note)
	}
	return notes
}

func TestPiResponseWireFormat(t *testing.T) {
	cancelled, err := json.Marshal(piResponse("ui-7", false, true))
	if err != nil {
		t.Fatal(err)
	}
	if string(cancelled) != `{"cancelled":true,"id":"ui-7","type":"extension_ui_response"}` {
		t.Fatalf("piResponse(cancelled) = %s, want the exact extension_ui_response shape", cancelled)
	}

	confirmed, err := json.Marshal(piResponse("ui-8", true, false))
	if err != nil {
		t.Fatal(err)
	}
	if string(confirmed) != `{"confirmed":true,"id":"ui-8","type":"extension_ui_response"}` {
		t.Fatalf("piResponse(confirmed) = %s, want the exact extension_ui_response shape", confirmed)
	}
}

// TestPiResponseEmittedShape pins the message a dialog the engine does not own
// receives: the shared helper, not a per-handler copy, builds it.
func TestPiResponseEmittedShape(t *testing.T) {
	f := newBridgeFixture(t, t.TempDir())

	feedNorm(f.engine, "extension_ui_request",
		dialogEvent("ui-9", "coconut://unregistered", `{}`))

	got := f.pi.sentMessages()
	if len(got) != 1 {
		t.Fatalf("expected 1 sidecar message, got %d: %v", len(got), got)
	}
	var msg map[string]any
	if err := json.Unmarshal([]byte(got[0]), &msg); err != nil {
		t.Fatal(err)
	}
	if msg["type"] != "extension_ui_response" || msg["id"] != "ui-9" {
		t.Fatalf("dismiss message = %v, want an extension_ui_response for ui-9", msg)
	}
	if msg["cancelled"] != true {
		t.Fatalf("dismiss message = %v, want cancelled:true", msg)
	}
	if _, ok := msg["confirmed"]; ok {
		t.Fatalf("dismiss message carries a confirmed key: %v", msg)
	}
	if len(f.engine.state.approvals) != 0 {
		t.Fatalf("unexpected approval registered: %+v", f.engine.state.approvals)
	}
}

// TestBridgeSharedPayloadCoversThreeTitles: each of the three titles builds
// the approval card from the shared payload type, and the id counter is
// allocated in the order the dialogs arrive.
func TestBridgeSharedPayloadCoversThreeTitles(t *testing.T) {
	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "a.md"), []byte("one\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	f := newBridgeFixture(t, ws)
	envFile := filepath.Join(t.TempDir(), "test.env")

	f.startToolCall(t, "tc-1", "propose_edit", `{"path":"a.md"}`)
	feedNorm(f.engine, "extension_ui_request", dialogEvent("ui-1", "coconut://propose_edit",
		`{"toolCallId":"tc-1","path":"a.md","what":"edit","why":"fix","steps":["s1"],"edits":[{"oldText":"one","newText":"two"}]}`))
	f.startToolCall(t, "tc-2", "run", `{"command":"ls -la"}`)
	feedNorm(f.engine, "extension_ui_request", dialogEvent("ui-2", "coconut://run",
		`{"toolCallId":"tc-2","command":"ls -la","what":"list","why":"layout","steps":["s2"]}`))
	f.startToolCall(t, "tc-3", "set_agent_env", `{"path":`+jsonMustQuote(envFile)+`}`)
	feedNorm(f.engine, "extension_ui_request", dialogEvent("ui-3", "coconut://set_agent_env",
		`{"toolCallId":"tc-3","path":"`+envFile+`","content":"COCONUT_TEST=1","what":"env","why":"configure","steps":["s3"]}`))

	if len(f.engine.state.approvals) != 3 {
		t.Fatalf("expected 3 approvals, got %d: %+v", len(f.engine.state.approvals), f.engine.state.approvals)
	}

	type want struct {
		id, kind, title, toolCallID, path, command, what, why, firstStep string
		steps                                                            int
	}
	wants := []want{
		{id: "ap-1", kind: protocol.ApprovalKindProposeEdit, title: "Edit " + filepath.Join(ws, "a.md"), toolCallID: "tc-1", path: filepath.Join(ws, "a.md"), what: "edit", why: "fix", firstStep: "s1", steps: 1},
		{id: "ap-2", kind: protocol.ApprovalKindBash, title: "Run command?", toolCallID: "tc-2", command: "ls -la", what: "list", why: "layout", firstStep: "s2", steps: 1},
		{id: "ap-3", kind: protocol.ApprovalKindProposeEdit, title: "Update agent env", toolCallID: "tc-3", path: envFile, what: "env", why: "configure", firstStep: "s3", steps: 1},
	}

	for i, w := range wants {
		got := f.engine.state.approvals[i]
		if got.ID != w.id || got.Kind != w.kind || got.Title != w.title ||
			got.ToolCallID != w.toolCallID || got.Path != w.path || got.Command != w.command ||
			got.What != w.what || got.Why != w.why || len(got.Steps) != w.steps ||
			(w.steps > 0 && got.Steps[0] != w.firstStep) {
			t.Fatalf("approval %d = %+v, want id %s kind %s title %s", i, got, w.id, w.kind, w.title)
		}
		pend, ok := f.engine.state.pendingByID[got.ID]
		if !ok {
			t.Fatalf("approval %s is not registered as pending", got.ID)
		}
		if pend.request.ID != got.ID || pend.toolCall != w.toolCallID {
			t.Fatalf("pending entry for %s = %+v, want tool call %s", got.ID, pend, w.toolCallID)
		}
	}

	// Both diff-carrying titles render the change they were asked to make; the
	// command-only title never carries one.
	if got := f.engine.state.approvals[0].Diff; got == "" {
		t.Fatal("propose_edit approval carries no diff")
	}
	if got := f.engine.state.approvals[2].Diff; got == "" {
		t.Fatal("set_agent_env approval carries no diff")
	}
	if got := f.engine.state.approvals[1].Diff; got != "" {
		t.Fatalf("run approval carries a diff: %q", got)
	}

	// The success path never answers the dialog: the card waits for the user,
	// so the sidecar's blocked dialog stays blocked.
	if msgs := f.pi.sentMessages(); len(msgs) != 0 {
		t.Fatalf("expected no sidecar messages on the success path, got %v", msgs)
	}

	// Each card is linked to the tool call that asked for it, and the pending
	// map is keyed by the allocated approval id.
	if call := f.engine.state.findToolCall("tc-2"); call == nil ||
		call.Status != protocol.ToolPendingApproval || call.ApprovalID != "ap-2" || call.Command != "ls -la" {
		t.Fatalf("tool call tc-2 not linked to the approval: %+v", call)
	}
	if got := f.engine.state.agentStatus; got != protocol.StatusAwaitingApproval {
		t.Fatalf("agent status = %q, want %q", got, protocol.StatusAwaitingApproval)
	}
	if _, _, ok := f.collect.find(t, isEvent(protocol.EvApprovalRequested)); !ok {
		t.Fatal("no approval.requested event emitted")
	}
}

// TestBridgeMalformedPayloadFailsFast pins the shared failure path: the
// dialog is cancelled, the user is told, and no approval is registered.
func TestBridgeMalformedPayloadFailsFast(t *testing.T) {
	cases := []struct{ title, label string }{
		{"coconut://propose_edit", "propose_edit"},
		{"coconut://run", "run"},
		{"coconut://set_agent_env", "agent-env"},
	}

	for _, tc := range cases {
		t.Run(tc.label, func(t *testing.T) {
			f := newBridgeFixture(t, t.TempDir())

			feedNorm(f.engine, "extension_ui_request", dialogEvent("ui-1", tc.title, `{not json`))

			if len(f.engine.state.approvals) != 0 || len(f.engine.state.pendingByID) != 0 {
				t.Fatalf("malformed payload registered an approval: %+v", f.engine.state.approvals)
			}
			if f.engine.state.toolCounter != 0 {
				t.Fatalf("toolCounter = %d, want 0 (no card was allocated)", f.engine.state.toolCounter)
			}

			msgs := f.pi.sentMessages()
			if len(msgs) != 1 {
				t.Fatalf("expected 1 sidecar message, got %v", msgs)
			}
			var msg map[string]any
			if err := json.Unmarshal([]byte(msgs[0]), &msg); err != nil {
				t.Fatal(err)
			}
			if msg["type"] != "extension_ui_response" || msg["id"] != "ui-1" || msg["cancelled"] != true {
				t.Fatalf("malformed response = %v, want a cancelled extension_ui_response for ui-1", msg)
			}
			if _, ok := msg["confirmed"]; ok {
				t.Fatalf("malformed response carries a confirmed key: %v", msg)
			}

			notes := f.notifications(t)
			if len(notes) != 1 {
				t.Fatalf("expected 1 notification, got %+v", notes)
			}
			if notes[0].Level != "error" {
				t.Errorf("notification level = %q, want error", notes[0].Level)
			}
			if w := "malformed " + tc.label + " approval request"; notes[0].Message != w {
				t.Errorf("notification = %q, want %q", notes[0].Message, w)
			}
		})
	}
}

// TestBridgeSetAgentEnvRefusesWorkspacePath pins the second, non-malformed
// failure path: an env path that resolves inside the workspace is refused with
// a warning and a cancelled response, and no card is registered.
func TestBridgeSetAgentEnvRefusesWorkspacePath(t *testing.T) {
	f := newBridgeFixture(t, t.TempDir())

	feedNorm(f.engine, "extension_ui_request", dialogEvent("ui-1", "coconut://set_agent_env",
		`{"toolCallId":"tc-4","path":"inside.env","content":"A=1","what":"env","why":"configure","steps":[]}`))

	if len(f.engine.state.approvals) != 0 || len(f.engine.state.pendingByID) != 0 {
		t.Fatalf("refused request registered an approval: %+v", f.engine.state.approvals)
	}
	if f.engine.state.toolCounter != 0 {
		t.Fatalf("toolCounter = %d, want 0 (no card was allocated)", f.engine.state.toolCounter)
	}

	msgs := f.pi.sentMessages()
	if len(msgs) != 1 {
		t.Fatalf("expected 1 sidecar message, got %v", msgs)
	}
	var msg map[string]any
	if err := json.Unmarshal([]byte(msgs[0]), &msg); err != nil {
		t.Fatal(err)
	}
	if msg["type"] != "extension_ui_response" || msg["id"] != "ui-1" || msg["cancelled"] != true {
		t.Fatalf("refusal response = %v, want a cancelled extension_ui_response for ui-1", msg)
	}
	if _, ok := msg["confirmed"]; ok {
		t.Fatalf("refusal response carries a confirmed key: %v", msg)
	}

	notes := f.notifications(t)
	if len(notes) != 1 {
		t.Fatalf("expected 1 notification, got %+v", notes)
	}
	if notes[0].Level != "warning" {
		t.Errorf("notification level = %q, want warning", notes[0].Level)
	}
	if w := "set_agent_env refused: the agent env path resolves inside the workspace"; notes[0].Message != w {
		t.Errorf("notification = %q, want %q", notes[0].Message, w)
	}
}

// TestBridgeApprovalRespondRoutesThroughHelper: answering a card from the
// frontend resolves the sidecar's blocked dialog through the shared helpers,
// with the same wire format the bridge produces.
func TestBridgeApprovalRespondRoutesThroughHelper(t *testing.T) {
	cases := []struct {
		decision string
		key      string
	}{
		{protocol.DecisionAllow, "confirmed"},
		{protocol.DecisionDismiss, "cancelled"},
	}

	for _, tc := range cases {
		t.Run(tc.decision, func(t *testing.T) {
			f := newBridgeFixture(t, t.TempDir())

			f.startToolCall(t, "tc-5", "run", `{"command":"ls"}`)
			feedNorm(f.engine, "extension_ui_request", dialogEvent("ui-1", "coconut://run",
				`{"toolCallId":"tc-5","command":"ls","what":"list","why":"layout","steps":[]}`))

			// routeCommand is the actor-only dispatch a real command arrives on;
			// the tests drive it directly on their own goroutine.
			payload, err := json.Marshal(protocol.ApprovalRespondPayload{ApprovalID: "ap-1", Decision: tc.decision})
			if err != nil {
				t.Fatal(err)
			}
			respond := make(chan []byte, 1)
			f.engine.routeCommand(protocol.Command{
				ID:      "cmd-1",
				Name:    protocol.CmdApprovalRespond,
				Payload: payload,
			}, respond)

			var resp protocol.CommandResponse
			if err := json.Unmarshal(<-respond, &resp); err != nil {
				t.Fatal(err)
			}
			if !resp.OK || resp.Error != nil {
				t.Fatalf("agent.approval.respond = %+v, want ok", resp)
			}

			msgs := f.pi.sentMessages()
			if len(msgs) != 1 {
				t.Fatalf("expected 1 sidecar message, got %v", msgs)
			}
			var msg map[string]any
			if err := json.Unmarshal([]byte(msgs[0]), &msg); err != nil {
				t.Fatal(err)
			}
			if msg["type"] != "extension_ui_response" || msg["id"] != "ui-1" {
				t.Fatalf("response = %v, want an extension_ui_response for ui-1", msg)
			}
			if msg[tc.key] != true {
				t.Fatalf("response = %v, want %s:true", msg, tc.key)
			}
			other := "cancelled"
			if tc.key == "cancelled" {
				other = "confirmed"
			}
			if _, ok := msg[other]; ok {
				t.Fatalf("response carries both decision keys: %v", msg)
			}

			if len(f.engine.state.approvals) != 0 || len(f.engine.state.pendingByID) != 0 {
				t.Fatalf("answered approval still pending: %+v", f.engine.state.pendingByID)
			}
			if call := f.engine.state.findToolCall("tc-5"); call == nil || call.Status != protocol.ToolRunning {
				t.Fatalf("tool call tc-5 = %+v, want status %q", call, protocol.ToolRunning)
			}
		})
	}
}
