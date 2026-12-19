package core

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

// TestBootSpecFreshWindow pins the fresh-window boot path: a BootSpec with
// Fresh: true (sent by window.new { fresh: true }) makes the first
// session.restore respond needsWorkspace: true WITHOUT restoring the shared
// last agent, starting a sidecar, or writing state.json.
func TestBootSpecFreshWindow(t *testing.T) {
	configDir := t.TempDir()
	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{
		ConfigDir: configDir,
		Emit:      collector.emit,
		Boot:      &BootSpec{Fresh: true},
	})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	defer engine.Shutdown()
	go engine.Run(context.Background())

	resp := sendCommand(t, engine, protocol.CmdSessionRestore, map[string]any{})
	if !resp.OK {
		t.Fatalf("session.restore: %+v", resp.Error)
	}
	payload, ok := resp.Payload.(map[string]any)
	if !ok {
		t.Fatalf("restore payload shape: %#v", resp.Payload)
	}
	if payload["needsWorkspace"] != true {
		t.Fatalf("fresh window must boot to needsWorkspace: true, got %#v", resp.Payload)
	}

	// No sidecar was started and nothing was restored: the snapshot is empty.
	var snap protocol.Snapshot
	if err := json.Unmarshal(engine.RequestSnapshot(), &snap); err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	if snap.State.Workspace.Path != "" {
		t.Fatalf("fresh window must have no workspace, got %q", snap.State.Workspace.Path)
	}
	if snap.State.AgentSlug != "" || snap.State.AgentName != "" {
		t.Fatalf("fresh window must have no agent, got slug=%q name=%q", snap.State.AgentSlug, snap.State.AgentName)
	}

	// No state.json was written (the fresh path must not touch persistence).
	if _, err := os.Stat(filepath.Join(configDir, "state.json")); err == nil {
		t.Fatal("fresh window must not write state.json")
	}

	// The boot spec was consumed: a second session.restore still reports
	// needsWorkspace (via the empty-workspace path, not the fresh path).
	resp = sendCommand(t, engine, protocol.CmdSessionRestore, map[string]any{})
	if !resp.OK {
		t.Fatalf("second session.restore: %+v", resp.Error)
	}
	if m, _ := resp.Payload.(map[string]any); m["needsWorkspace"] != true {
		t.Fatalf("second restore must also report needsWorkspace: true, got %#v", resp.Payload)
	}
}
