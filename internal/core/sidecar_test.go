package core

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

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
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit})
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
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit})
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
