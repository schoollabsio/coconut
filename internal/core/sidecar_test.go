package core

import (
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jschool/coconut/internal/piadapter"
	"github.com/jschool/coconut/internal/protocol"
)

// Transcript restore: v3 assistant messages carry toolCall blocks; role
// "toolResult" messages carry the final output text — both must be stamped
// onto the restored call so the panel shows it after a session reload.
func TestRebuildToolCallsRestoresOutput(t *testing.T) {
	dir := t.TempDir()
	workspace := t.TempDir()
	transcript := filepath.Join(dir, "session.jsonl")
	lines := []string{
		`{"type":"message","id":"m1","parentId":null,"timestamp":"2026-12-03T00:00:00Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_1","name":"run","arguments":{"command":"ls -la","what":"List files","why":"Need to see the layout"}}]}}`,
		`{"type":"message","id":"m2","parentId":"m1","timestamp":"2026-12-03T00:00:01Z","message":{"role":"toolResult","toolCallId":"call_1","toolName":"run","content":[{"type":"text","text":"total 42\nfile.txt\n"}],"isError":false}}`,
	}
	if err := os.WriteFile(transcript, []byte(strings.Join(lines, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = workspace
	engine.rebuildToolCallsLocked(transcript)

	if len(engine.state.restoredToolCalls) != 1 {
		t.Fatalf("expected 1 restored call, got %d", len(engine.state.restoredToolCalls))
	}
	call := engine.state.restoredToolCalls[0].call
	if call.Output != "total 42\nfile.txt\n" {
		t.Fatalf("restored Output = %q, want the toolResult text", call.Output)
	}
	if call.Status != protocol.ToolDone {
		t.Errorf("restored Status = %q, want %s", call.Status, protocol.ToolDone)
	}
	if call.Command != "ls -la" {
		t.Errorf("restored Command = %q, want %q", call.Command, "ls -la")
	}
}

// TestStopSidecarAllowsFinalFlush verifies that closing a sidecar does not
// kill it before its final transcript write. pi emits message_end to RPC
// listeners before persisting that message, so an immediate Kill can lose the
// last assistant text even though the live UI received it.
func TestStopSidecarAllowsFinalFlush(t *testing.T) {
	if _, err := os.Stat("/bin/sh"); err != nil {
		t.Skip("/bin/sh not available (non-Linux)")
	}
	marker := filepath.Join(t.TempDir(), "final-flush")
	client, cmd, err := piadapter.StartProcess(piadapter.ProcessConfig{
		Binary: "/bin/sh",
		Args:   []string{"-c", "cat >/dev/null; printf graceful > \"$1\"", "sh", marker},
	}, []string{"PATH=/usr/bin:/bin"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = client.Close()
		_ = cmd.Process.Kill()
	})

	e := &Engine{pi: client, piProc: cmd.Process, piUp: true}
	e.stopSidecarLocked()

	select {
	case <-client.Exited():
	case <-time.After(3 * time.Second):
		t.Fatal("sidecar did not exit")
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("sidecar was killed before its final flush: %v", err)
	}
}

// Transcript restore: an errored toolResult marks the call as errored.
func TestRebuildToolCallsRestoresErrorStatus(t *testing.T) {
	dir := t.TempDir()
	workspace := t.TempDir()
	transcript := filepath.Join(dir, "session.jsonl")
	lines := []string{
		`{"type":"message","id":"m1","parentId":null,"timestamp":"2026-12-03T00:00:00Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_2","name":"run","arguments":{"command":"false"}}]}}`,
		`{"type":"message","id":"m2","parentId":"m1","timestamp":"2026-12-03T00:00:01Z","message":{"role":"toolResult","toolCallId":"call_2","toolName":"run","content":[{"type":"text","text":"exit 1"}],"isError":true}}`,
	}
	if err := os.WriteFile(transcript, []byte(strings.Join(lines, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = workspace
	engine.rebuildToolCallsLocked(transcript)

	if len(engine.state.restoredToolCalls) != 1 {
		t.Fatalf("expected 1 restored call, got %d", len(engine.state.restoredToolCalls))
	}
	call := engine.state.restoredToolCalls[0].call
	if call.Status != protocol.ToolError {
		t.Errorf("restored Status = %q, want %s", call.Status, protocol.ToolError)
	}
	if call.Output != "exit 1" {
		t.Fatalf("restored Output = %q, want %q", call.Output, "exit 1")
	}
}

// TestToolCallEntryConstructionParity guards the shared toolCallEntry
// helper: a tool call described by a v3 message toolCall block and the same
// tool call described by a tool_execution_start line must produce identical
// restoredToolCall output, so the two transcript branches cannot drift.
func TestToolCallEntryConstructionParity(t *testing.T) {
	cases := []struct {
		name       string
		toolCallID string
		toolName   string
		args       string
	}{
		{"simple command", "call_eq", "run", `{"command":"ls -la","what":"List files","why":"Need to see the layout"}`},
		{"show_content path", "call_eq", "show_content", `{"path":"notes.md","command":"cat notes.md"}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			messageTranscript := filepath.Join(dir, "message.jsonl")
			messageLine := `{"type":"message","id":"m1","parentId":null,"timestamp":"2026-12-03T00:00:00Z","message":{"role":"assistant","content":[{"type":"toolCall","id":` +
				strconv.Quote(tc.toolCallID) + `,"name":` + strconv.Quote(tc.toolName) + `,"arguments":` + tc.args + `}]}}`
			if err := os.WriteFile(messageTranscript, []byte(messageLine), 0o644); err != nil {
				t.Fatal(err)
			}
			eventTranscript := filepath.Join(dir, "event.jsonl")
			eventLine := `{"type":"tool_execution_start","toolCallId":` + strconv.Quote(tc.toolCallID) + `,"toolName":` + strconv.Quote(tc.toolName) + `,"args":` + tc.args + `}`
			if err := os.WriteFile(eventTranscript, []byte(eventLine), 0o644); err != nil {
				t.Fatal(err)
			}

			restore := func(path string) restoredToolCall {
				collector := &envelopeCollector{}
				engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
				if err != nil {
					t.Fatal(err)
				}
				engine.state.workspacePath = t.TempDir()
				engine.rebuildToolCallsLocked(path)
				if len(engine.state.restoredToolCalls) != 1 {
					t.Fatalf("expected 1 restored call, got %d", len(engine.state.restoredToolCalls))
				}
				return engine.state.restoredToolCalls[0]
			}

			viaMessage := restore(messageTranscript)
			viaEvent := restore(eventTranscript)
			if !reflect.DeepEqual(viaMessage, viaEvent) {
				t.Fatalf("message and event transcripts produced different restored tool calls:\n%+v\n%+v", viaMessage, viaEvent)
			}
		})
	}
}
