package core

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/jschool/coconut/internal/bundled"
	"github.com/jschool/coconut/internal/protocol"
)

// unmarshalPayload re-decodes a CommandResponse's generic payload.
func unmarshalPayload(t *testing.T, resp protocol.CommandResponse, v any) {
	t.Helper()
	raw, err := json.Marshal(resp.Payload)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, v); err != nil {
		t.Fatalf("payload shape: %v (%s)", err, raw)
	}
}

// writeFakeSession creates a pi-v3-style transcript fixture.
func writeFakeSession(t *testing.T, path, name, firstUserMsg string, withMessages bool) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	content := `{"type":"session","version":3,"id":"x","timestamp":"2026-08-31T02:11:07.454Z","cwd":"/ws"}` + "\n" +
		`{"type":"session_info","id":"1","timestamp":"2026-08-31T02:11:07.454Z","name":"` + name + `"}` + "\n"
	if withMessages {
		content += `{"type":"message","id":"2","timestamp":"2026-08-31T02:11:13.013Z","message":{"role":"user","content":[{"type":"text","text":"` + firstUserMsg + `"}]}}` + "\n" +
			`{"type":"message","id":"3","timestamp":"2026-08-31T02:11:14.013Z","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}` + "\n"
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestScanAgents(t *testing.T) {
	workspace := t.TempDir()

	// Agent "frontend": two real sessions + one abandoned empty launch file.
	writeFakeSession(t, filepath.Join(sessionsDirFor(workspace, "frontend"), "a.jsonl"), "Frontend", "fix the button", true)
	writeFakeSession(t, filepath.Join(sessionsDirFor(workspace, "frontend"), "b.jsonl"), "Frontend", "add a test", true)
	writeFakeSession(t, filepath.Join(sessionsDirFor(workspace, "frontend"), "empty.jsonl"), "Frontend", "", false)

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = workspace
	engine.state.app.WorkspacePath = workspace
	// Mark frontend as the workspace's last agent with a known transcript.
	ws := engine.state.app.ws(workspace)
	ws.LastAgent = "frontend"
	ws.agent("frontend").LastSessionFile = filepath.Join(sessionsDirFor(workspace, "frontend"), "a.jsonl")

	agents := engine.scanAgentsLocked()
	if len(agents) != 1 {
		t.Fatalf("expected 1 agent (frontend), got %d: %+v", len(agents), agents)
	}

	front := agents[0] // current first
	if front.Slug != "frontend" || !front.Current || front.Name != "Frontend" {
		t.Fatalf("frontend summary wrong: %+v", front)
	}
	if len(front.Sessions) != 2 {
		t.Fatalf("empty session should be hidden, got %d sessions", len(front.Sessions))
	}
	if !front.Sessions[0].Current && !front.Sessions[1].Current {
		t.Fatal("recorded last session should be marked current")
	}
	if front.Sessions[0].Preview == "" || front.Sessions[0].StartedAt == "" {
		t.Fatalf("session missing preview/startedAt: %+v", front.Sessions[0])
	}
}

// TestScanAgentsIsPureRead (issue #223): scanAgentsLocked never migrates or
// mutates anything — with a legacy pre-agents layout and no .coconut/agents,
// it returns the pure inventory (empty), leaves the filesystem untouched,
// emits no notifications, and never lazily creates a Workspaces state entry.
// Migration coverage lives at the lifecycle point
// (ensureWorkspaceLayoutLocked) instead.
func TestScanAgentsIsPureRead(t *testing.T) {
	workspace := t.TempDir()

	// Legacy pre-agents layout, no .coconut/agents/ at all.
	legacyDir := filepath.Join(workspace, ".coconut", "sessions", "legacy-bot")
	writeFakeSession(t, filepath.Join(legacyDir, "old.jsonl"), "Legacy Bot", "hello from the past", true)

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = workspace
	engine.state.app.WorkspacePath = workspace

	agents := engine.scanAgentsLocked()
	if len(agents) != 0 {
		t.Fatalf("pure scan must not discover the unmigrated legacy agent, got %+v", agents)
	}

	// No notifications emitted from a pure read.
	for _, raw := range collector.envs {
		var head struct {
			Type string `json:"type"`
			Name string `json:"name"`
		}
		if err := json.Unmarshal(raw, &head); err == nil && head.Type == "event" && head.Name == protocol.EvNotification {
			t.Fatalf("scan must not emit notifications, got %s", raw)
		}
	}

	// Filesystem unchanged: legacy tree intact, no agents/ created.
	if !bundled.RegularFile(filepath.Join(legacyDir, "old.jsonl")) {
		t.Fatal("legacy session was moved/removed by the scan")
	}
	if !dirExists(legacyDir) {
		t.Fatal("legacy sessions dir was removed by the scan")
	}
	if dirExists(filepath.Join(workspace, ".coconut", "agents")) {
		t.Fatal("scan must not create .coconut/agents")
	}

	// In-memory state unchanged too: the scan only reads the Workspaces map,
	// never inserts into it (an absent entry means "no recorded state").
	if len(engine.state.app.Workspaces) != 0 {
		t.Fatalf("scan must not create Workspaces entries, got %d: %+v",
			len(engine.state.app.Workspaces), engine.state.app.Workspaces)
	}
}

// TestScanAgentsIsPureReadInMemoryState (issue #223 + review): the pure-read
// contract covers the in-memory engine state. The scan must not create a
// Workspaces entry when the map lacks one, and must not mutate a recorded
// entry.
func TestScanAgentsIsPureReadInMemoryState(t *testing.T) {
	workspace := t.TempDir()
	writeFakeSession(t, filepath.Join(sessionsDirFor(workspace, "frontend"), "a.jsonl"), "Frontend", "fix the button", true)

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = workspace
	engine.state.app.WorkspacePath = workspace

	// Case 1: the map exists but has no entry for this workspace — the scan
	// reads it as "no recorded state" and must not insert one.
	engine.state.app.Workspaces = map[string]*workspaceState{"/other": {LastAgent: "backend"}}
	agents := engine.scanAgentsLocked()
	if len(agents) != 1 || agents[0].Slug != "frontend" {
		t.Fatalf("unexpected inventory: %+v", agents)
	}
	if agents[0].Name != "Frontend" || agents[0].Current {
		t.Fatalf("unrecorded workspace state must not mark a current agent: %+v", agents[0])
	}
	if len(engine.state.app.Workspaces) != 1 {
		t.Fatalf("scan must not create a Workspaces entry, got %d: %+v",
			len(engine.state.app.Workspaces), engine.state.app.Workspaces)
	}
	if other, _ := engine.state.app.Workspaces["/other"]; other == nil || other.LastAgent != "backend" {
		t.Fatalf("scan must not mutate recorded workspace state: %+v", other)
	}

	// Case 2: the map HAS an entry for this workspace — the scan reads it
	// verbatim and never writes back.
	recorded := &workspaceState{LastAgent: "frontend"}
	recorded.Agents = map[string]*agentState{
		"frontend": {LastSessionFile: filepath.Join(sessionsDirFor(workspace, "frontend"), "a.jsonl")},
	}
	engine.state.app.Workspaces[workspace] = recorded

	agents = engine.scanAgentsLocked()
	if len(agents) != 1 || !agents[0].Current || len(agents[0].Sessions) != 1 || !agents[0].Sessions[0].Current {
		t.Fatalf("recorded state not honored by the scan: %+v", agents)
	}
	if got := engine.state.app.Workspaces[workspace]; got != recorded {
		t.Fatal("scan replaced the recorded workspace state entry")
	}
	if recorded.LastAgent != "frontend" || len(recorded.Agents) != 1 {
		t.Fatal("scan mutated the recorded workspace state entry")
	}
	if a := recorded.Agents["frontend"]; a == nil || a.LastSessionFile == "" {
		t.Fatalf("recorded agent state mutated: %+v", recorded.Agents)
	}
	if len(engine.state.app.Workspaces) != 2 {
		t.Fatalf("scan must not add or drop Workspaces entries: %+v", engine.state.app.Workspaces)
	}
}

// TestEnsureWorkspaceLayoutLockedMigrates: the legacy migration runs at the
// explicit lifecycle point (issue #223), not during the scan.
func TestEnsureWorkspaceLayoutLockedMigrates(t *testing.T) {
	workspace := t.TempDir()
	writeFakeSession(t, filepath.Join(workspace, ".coconut", "sessions", "legacy-bot", "old.jsonl"), "Legacy Bot", "hello from the past", true)

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = workspace
	engine.state.app.WorkspacePath = workspace

	engine.ensureWorkspaceLayoutLocked()

	// No warning on a clean migration.
	if _, _, ok := collector.find(t, func(envType, name string, _ json.RawMessage) bool {
		return envType == "event" && name == protocol.EvNotification
	}); ok {
		t.Fatal("clean migration must not surface a warning")
	}

	// The legacy tree moved into the agents layout, legacy root removed.
	if !bundled.RegularFile(filepath.Join(sessionsDirFor(workspace, "legacy-bot"), "old.jsonl")) {
		t.Fatal("legacy session not moved into agents layout")
	}
	if dirExists(filepath.Join(workspace, ".coconut", "sessions")) {
		t.Fatal("legacy sessions root should be gone after migration")
	}

	// The subsequent scan now sees the migrated agent.
	agents := engine.scanAgentsLocked()
	if len(agents) != 1 || agents[0].Slug != "legacy-bot" || len(agents[0].Sessions) != 1 {
		t.Fatalf("scan after migration wrong: %+v", agents)
	}
	if agents[0].Sessions[0].Preview != "hello from the past" {
		t.Fatalf("preview = %q", agents[0].Sessions[0].Preview)
	}
}

// workspace.set on a workspace WITH agents must not auto-start the sidecar;
// the frontend picks via agent.open.
func TestWorkspaceSetNeedsPick(t *testing.T) {
	if testing.Short() {
		t.Skip("integration test")
	}
	fakepi := buildFakepi(t)
	workspace := t.TempDir()
	writeFakeSession(t, filepath.Join(sessionsDirFor(workspace, "primary"), "a.jsonl"), "Primary", "earlier work", true)

	t.Setenv("COCONUT_PI_BINARY", fakepi)
	t.Setenv("COCONUT_PI_SCENARIO", "")

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go engine.Run(ctx)
	defer engine.Shutdown()

	resp := sendCommand(t, engine, protocol.CmdWorkspaceSet, map[string]any{"path": workspace})
	if !resp.OK {
		t.Fatalf("workspace.set failed: %+v", resp.Error)
	}
	var payload struct {
		NeedsPick bool                    `json:"needsPick"`
		Agents    []protocol.AgentSummary `json:"agents"`
	}
	unmarshalPayload(t, resp, &payload)
	if !payload.NeedsPick || len(payload.Agents) != 1 || payload.Agents[0].Slug != "primary" {
		t.Fatalf("expected needsPick with primary agent: %+v", payload)
	}
	if engine.piUp {
		t.Fatal("sidecar must not auto-start when agents exist")
	}

	// Opening the agent starts the sidecar and restores its session.
	resp = sendCommand(t, engine, protocol.CmdAgentOpen, map[string]any{"slug": "primary"})
	if !resp.OK {
		t.Fatalf("agent.open failed: %+v", resp.Error)
	}
	if _, ok := collector.waitFor(t, 10*time.Second, "session.restored", isEvent(protocol.EvSessionRestored)); !ok {
		t.Fatal("session.restored never emitted")
	}
	agent := engine.state.app.ws(workspace).agent("primary")
	if agent.LastSessionFile == "" {
		t.Fatal("last session file not tracked after open")
	}
}

// agent.reset starts a new underlying pi session in place.
func TestAgentResetFlow(t *testing.T) {
	if testing.Short() {
		t.Skip("integration test")
	}
	fakepi := buildFakepi(t)
	workspace := t.TempDir()

	t.Setenv("COCONUT_PI_BINARY", fakepi)
	t.Setenv("COCONUT_PI_SCENARIO", "")

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go engine.Run(ctx)
	defer engine.Shutdown()

	// Fresh workspace → auto-starts the default agent.
	resp := sendCommand(t, engine, protocol.CmdWorkspaceSet, map[string]any{"path": workspace})
	if !resp.OK {
		t.Fatalf("workspace.set failed: %+v", resp.Error)
	}
	if _, ok := collector.waitFor(t, 10*time.Second, "session.restored", isEvent(protocol.EvSessionRestored)); !ok {
		t.Fatal("session.restored never emitted")
	}
	before := engine.state.app.ws(workspace).agent("primary").LastSessionFile
	if filepath.Base(before) != "session-1.jsonl" {
		t.Fatalf("unexpected initial session file: %q", before)
	}

	resp = sendCommand(t, engine, protocol.CmdAgentReset, nil)
	if !resp.OK {
		t.Fatalf("agent.reset failed: %+v", resp.Error)
	}
	if _, ok := collector.waitFor(t, 10*time.Second, "agent.session.reset", isEvent(protocol.EvAgentReset)); !ok {
		t.Fatal("agent.session.reset never emitted")
	}
	after := engine.state.app.ws(workspace).agent("primary").LastSessionFile
	if filepath.Base(after) != "session-2.jsonl" {
		t.Fatalf("session file did not advance: %q", after)
	}
}

// Renaming an agent updates the live session (set_session_name) and defers
// the directory move to the next launch, where it re-keys the agent.
func TestAgentRenameDefersAndApplies(t *testing.T) {
	if testing.Short() {
		t.Skip("integration test")
	}
	fakepi := buildFakepi(t)
	workspace := t.TempDir()
	configDir := t.TempDir()

	t.Setenv("COCONUT_PI_BINARY", fakepi)
	t.Setenv("COCONUT_PI_SCENARIO", "")

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: configDir, Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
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

	resp = sendCommand(t, engine, protocol.CmdAgentRename, map[string]any{"name": "Backend Bot"})
	if !resp.OK {
		t.Fatalf("agent.rename failed: %+v", resp.Error)
	}
	// Assert the staged rename from the persisted state file (a plain file
	// read) and via the actor-routed snapshot, so this test never reads
	// actor-owned memory from the test goroutine.
	st := loadState(configDir)
	ws := st.Workspaces[workspace]
	if ws == nil {
		t.Fatal("workspace state not persisted")
	}
	agent := ws.Agents["primary"]
	if agent == nil || agent.Name != "Backend Bot" || agent.PendingSlug != "backend-bot" {
		t.Fatalf("rename not staged: %+v", ws.Agents)
	}
	var snap protocol.Snapshot
	if err := json.Unmarshal(engine.RequestSnapshot(), &snap); err != nil {
		t.Fatal(err)
	}
	if snap.State.AgentName != "Backend Bot" {
		t.Fatalf("runtime name not updated: %q", snap.State.AgentName)
	}

	// Simulate next launch through the actor command envelope: agent.open
	// stops the sidecar and starts it again, so the deferred move applies.
	// (Calling stopSidecarLocked/startSidecarLocked directly from this
	// goroutine would race the actor's exit watcher.)
	resp = sendCommand(t, engine, protocol.CmdAgentOpen, map[string]any{"slug": "primary"})
	if !resp.OK {
		t.Fatalf("agent.open failed: %+v", resp.Error)
	}
	var opened struct {
		AgentSlug string `json:"agentSlug"`
		AgentName string `json:"agentName"`
	}
	unmarshalPayload(t, resp, &opened)
	if opened.AgentSlug != "backend-bot" {
		t.Fatalf("agent not re-keyed: %q", opened.AgentSlug)
	}
	if err := json.Unmarshal(engine.RequestSnapshot(), &snap); err != nil {
		t.Fatal(err)
	}
	if snap.State.AgentSlug != "backend-bot" {
		t.Fatalf("snapshot agent slug not re-keyed: %q", snap.State.AgentSlug)
	}

	st = loadState(configDir)
	ws = st.Workspaces[workspace]
	if ws.Agents["backend-bot"] == nil || ws.Agents["primary"] != nil {
		t.Fatalf("map not re-keyed: %+v", ws.Agents)
	}
	if ws.LastAgent != "backend-bot" {
		t.Fatalf("lastAgent not updated: %q", ws.LastAgent)
	}

	// The intentional stop must not trigger an automatic restart: let any
	// queued exit notification from the old sidecar be delivered, then check
	// that no agent.sidecar.lost event was emitted.
	time.Sleep(300 * time.Millisecond)
	if _, _, ok := collector.find(t, isEvent(protocol.EvSidecarLost)); ok {
		t.Fatal("agent.sidecar.lost emitted for an intentional stop")
	}
}

// agent.open by NAME creates a new agent (slug derived server-side).
func TestAgentOpenByName(t *testing.T) {
	if testing.Short() {
		t.Skip("integration test")
	}
	fakepi := buildFakepi(t)
	workspace := t.TempDir()

	t.Setenv("COCONUT_PI_BINARY", fakepi)
	t.Setenv("COCONUT_PI_SCENARIO", "")

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go engine.Run(ctx)
	defer engine.Shutdown()

	sendCommand(t, engine, protocol.CmdWorkspaceSet, map[string]any{"path": workspace})
	if _, ok := collector.waitFor(t, 10*time.Second, "session.restored", isEvent(protocol.EvSessionRestored)); !ok {
		t.Fatal("session.restored never emitted")
	}

	resp := sendCommand(t, engine, protocol.CmdAgentOpen, map[string]any{"name": "Frontend Agent", "new": true})
	if !resp.OK {
		t.Fatalf("agent.open by name failed: %+v", resp.Error)
	}
	if engine.state.agentSlug != "frontend-agent" || engine.state.agentName != "Frontend Agent" {
		t.Fatalf("new agent wrong: slug=%q name=%q", engine.state.agentSlug, engine.state.agentName)
	}
	if !dirExists(sessionsDirFor(workspace, "frontend-agent")) {
		t.Fatal("new agent sessions dir not created")
	}
}
