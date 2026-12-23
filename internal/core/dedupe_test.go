package core

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"

	"github.com/jschool/coconut/internal/protocol"
)

// Regression suite for #108: a single user message showed up 3–6 times in
// the timeline on an out-of-date build. The backend side of the fix has two
// guarantees pinned here:
//
//  1. agent.start appends the user echo exactly once and emits exactly one
//     agent.message.appended — one command, one message, one prompt.
//  2. A duplicated pi event (redelivered message_end, e.g. across a sidecar
//     hiccup) is absorbed: the streaming guard in endStream makes the second
//     finalize a no-op, so no second agent.message.appended is emitted.

// A duplicated message_end must not emit a second assistant message.
func TestReplayedMessageEndEmitsOnce(t *testing.T) {
	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}

	const endEvent = `{"message":{"role":"assistant","content":[{"type":"text","text":"hello"}]}}`
	feedNorm(engine, "message_start", `{}`)
	feedNorm(engine, "message_update", `{"assistantMessageEvent":{"type":"text_delta","delta":"hello"}}`)
	feedNorm(engine, "message_end", endEvent)
	// The same message_end delivered again (transport/sidecar replay).
	feedNorm(engine, "message_end", endEvent)
	// A user-role message_end is never surfaced either (normalize.go filters
	// non-assistant roles) — pin that a replay cannot inject a user row.
	feedNorm(engine, "message_end", `{"message":{"role":"user","content":[{"type":"text","text":"hi"}]}}`)

	emitted := 0
	collector.mu.Lock()
	for _, raw := range collector.envs {
		var head struct {
			Type string `json:"type"`
			Name string `json:"name"`
		}
		if err := json.Unmarshal(raw, &head); err != nil {
			continue
		}
		if head.Type == "event" && head.Name == protocol.EvAgentMessage {
			emitted++
		}
	}
	collector.mu.Unlock()
	if emitted != 1 {
		t.Fatalf("agent.message.appended emitted %d times, want 1", emitted)
	}
	if got := len(engine.state.messages); got != 1 {
		t.Fatalf("expected exactly 1 message in state, got %d: %+v", got, engine.state.messages)
	}
	if engine.state.streaming {
		t.Fatal("streaming flag left set after replayed message_end")
	}
}

// agent.start emits exactly one user-message echo and the snapshot holds
// exactly one user row for the prompt.
func TestAgentStartEmitsUserMessageOnce(t *testing.T) {
	if testing.Short() {
		t.Skip("integration test")
	}

	fakepi := buildFakepi(t)
	scenario, err := filepath.Abs("../../testdata/scenarios/todo-app.json")
	if err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()

	t.Setenv("COCONUT_PI_BINARY", fakepi)
	t.Setenv("COCONUT_PI_SCENARIO", scenario)

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{
		ConfigDir: t.TempDir(),
		Emit:      collector.emit,
		Updater:   noopUpdater{},
	})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go engine.Run(ctx)
	defer engine.Shutdown()

	resp := sendCommand(t, engine, protocol.CmdWorkspaceSet, map[string]any{"path": workspace})
	if !resp.OK {
		t.Fatalf("workspace.set failed: %+v", resp.Error)
	}
	if _, ok := collector.waitFor(t, 10*time.Second, "session.restored", isEvent(protocol.EvSessionRestored)); !ok {
		t.Fatal("session.restored never emitted")
	}

	const prompt = "which provider serves the model selector?"
	resp = sendCommand(t, engine, protocol.CmdAgentStart, map[string]any{"prompt": prompt})
	if !resp.OK {
		t.Fatalf("agent.start failed: %+v", resp.Error)
	}
	if _, ok := collector.waitFor(t, 10*time.Second, "agent.completed", isEvent(protocol.EvAgentCompleted)); !ok {
		t.Fatal("agent.completed never emitted")
	}

	// Exactly one user-role agent.message.appended for the one prompt.
	userAppends := 0
	collector.mu.Lock()
	for _, raw := range collector.envs {
		var head struct {
			Type    string          `json:"type"`
			Name    string          `json:"name"`
			Payload json.RawMessage `json:"payload"`
		}
		if err := json.Unmarshal(raw, &head); err != nil {
			continue
		}
		if head.Type != "event" || head.Name != protocol.EvAgentMessage {
			continue
		}
		var msg protocol.ChatMessage
		if err := json.Unmarshal(head.Payload, &msg); err != nil {
			continue
		}
		if msg.Role == "user" && msg.Text == prompt {
			userAppends++
		}
	}
	collector.mu.Unlock()
	if userAppends != 1 {
		t.Fatalf("user prompt appended %d times, want 1", userAppends)
	}

	// The snapshot agrees: one user row carrying the prompt text.
	var snap protocol.Snapshot
	if err := json.Unmarshal(engine.RequestSnapshot(), &snap); err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	userRows := 0
	for _, m := range snap.State.Agent.Messages {
		if m.Role == "user" && m.Text == prompt {
			userRows++
		}
	}
	if userRows != 1 {
		t.Fatalf("snapshot has %d user rows for the prompt, want 1: %+v", userRows, snap.State.Agent.Messages)
	}
}
