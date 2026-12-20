package core

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Issue #147: workspace migration / workspace-derived writes must fail closed.
//
// Every test here builds a SHORT symlink fixture inside t.TempDir() and
// asserts the guarded primitive refuses to act: nothing is renamed, nothing
// is written outside the resolved workspace, and state is untouched. The
// destructive payload (a symlinked .coconut/sessions root whose entries get
// moved into the workspace) is never reproduced against real directories —
// the "victim" trees are throwaway temp dirs owned by the test.
// ---------------------------------------------------------------------------

func TestResolveContainedLegitAndEscapes(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut", "agents", "a"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Legitimate path resolves inside the workspace.
	got, err := resolveContained(workspace, filepath.Join(workspace, ".coconut", "agents", "a"), true)
	if err != nil {
		t.Fatalf("legit path rejected: %v", err)
	}
	root, _ := resolveWorkspaceRoot(workspace)
	if !staysInsideWorkspace(root, got) {
		t.Fatalf("resolved path %q not inside root %q", got, root)
	}

	// Non-existent trailing components are fine (requireDir=false).
	if _, err := resolveContained(workspace, filepath.Join(workspace, ".coconut", "agents", "new-slug", "sessions"), false); err != nil {
		t.Fatalf("missing-tail path rejected: %v", err)
	}

	// requireDir on a missing path fails.
	if _, err := resolveContained(workspace, filepath.Join(workspace, ".coconut", "agents", "new-slug"), true); !errors.Is(err, ErrContainment) {
		t.Fatalf("missing requireDir path: err = %v, want ErrContainment", err)
	}

	// A path that escapes the workspace (via "..") is rejected.
	escape := filepath.Join(workspace, "..", filepath.Base(workspace)+"-escaped")
	if _, err := resolveContained(workspace, escape, false); !errors.Is(err, ErrContainment) {
		t.Fatalf("escape path: err = %v, want ErrContainment", err)
	}
}

func TestResolveContainedRejectsSymlinkComponent(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	agents := filepath.Join(workspace, ".coconut", "agents")
	if err := os.MkdirAll(agents, 0o755); err != nil {
		t.Fatal(err)
	}
	// .coconut/agents -> outside (a corrupted/attacker-shaped layout).
	if err := os.Remove(agents); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, agents); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	// Even though the symlink target is a real dir, the component itself is
	// a symlink → typed error.
	if _, err := resolveContained(workspace, filepath.Join(agents, "x"), false); !errors.Is(err, ErrContainment) {
		t.Fatalf("symlinked component: err = %v, want ErrContainment", err)
	}
	// A symlink whose target resolves back INSIDE the workspace is still a
	// violation — the ownership model requires real directories.
	inner := filepath.Join(workspace, ".coconut", "real")
	if err := os.MkdirAll(inner, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(workspace, ".coconut", "alias")
	if err := os.Symlink(inner, link); err != nil {
		t.Fatal(err)
	}
	if _, err := resolveContained(workspace, filepath.Join(link, "f"), false); !errors.Is(err, ErrContainment) {
		t.Fatalf("in-workspace symlink component: err = %v, want ErrContainment", err)
	}
}

func TestMigrateLegacyLayoutSymlinkedSessionsRoot(t *testing.T) {
	workspace := t.TempDir()
	victim := t.TempDir()
	secret := filepath.Join(victim, "SecretDir")
	if err := os.MkdirAll(secret, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(secret, "data.jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	coconut := filepath.Join(workspace, ".coconut")
	if err := os.MkdirAll(coconut, 0o755); err != nil {
		t.Fatal(err)
	}
	legacyRoot := filepath.Join(coconut, "sessions")
	if err := os.Symlink(victim, legacyRoot); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	err := migrateLegacyLayout(workspace)
	if !errors.Is(err, ErrContainment) {
		t.Fatalf("symlinked legacy root: err = %v, want ErrContainment", err)
	}
	// Fail closed: nothing moved, nothing removed.
	if !fileExists(filepath.Join(secret, "data.jsonl")) {
		t.Fatal("victim content was moved/removed — migration followed the symlink")
	}
	if !dirExists(secret) {
		t.Fatal("victim directory escaped the workspace")
	}
	if dirExists(filepath.Join(coconut, "agents")) {
		t.Fatal("agents tree must not be created on a skipped migration")
	}
	if _, err := os.Lstat(legacyRoot); err != nil {
		t.Fatalf("symlinked legacy root itself must not be removed: %v", err)
	}
}

func TestMigrateLegacyLayoutSymlinkedCoconut(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(outside, "sessions", "bot"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "sessions", "bot", "s.jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(workspace, ".coconut")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	if err := migrateLegacyLayout(workspace); !errors.Is(err, ErrContainment) {
		t.Fatalf("symlinked .coconut: err = %v, want ErrContainment", err)
	}
	if !fileExists(filepath.Join(outside, "sessions", "bot", "s.jsonl")) {
		t.Fatal("legacy entry moved out of a symlinked .coconut target")
	}
}

func TestMigrateLegacyLayoutSymlinkedAgents(t *testing.T) {
	workspace := t.TempDir()
	target := t.TempDir()
	legacy := filepath.Join(workspace, ".coconut", "sessions", "bot")
	if err := os.MkdirAll(legacy, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacy, "s.jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(workspace, ".coconut", "agents")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	if err := migrateLegacyLayout(workspace); !errors.Is(err, ErrContainment) {
		t.Fatalf("symlinked agents dir: err = %v, want ErrContainment", err)
	}
	if !fileExists(filepath.Join(legacy, "s.jsonl")) {
		t.Fatal("entry moved although the agents root is a symlink")
	}
	if len(mustReadDir(t, target)) != 0 {
		t.Fatal("symlink target must be untouched")
	}
}

func TestMigrateLegacyLayoutNoLegacyIsSilent(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut", "agents"), 0o755); err != nil {
		t.Fatal(err)
	}
	// No .coconut/sessions at all → nothing to migrate, no error (this is the
	// steady state for every already-migrated workspace; a warning here
	// would fire on every agent.list).
	if err := migrateLegacyLayout(workspace); err != nil {
		t.Fatalf("no legacy layout should be silent, got %v", err)
	}
	// Collision semantics preserved: an existing agent dir with the same slug
	// leaves the legacy entry untouched and the legacy root in place.
	entry := filepath.Join(workspace, ".coconut", "sessions", "bot")
	if err := os.MkdirAll(entry, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(entry, "s.jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(sessionsDirFor(workspace, "bot"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := migrateLegacyLayout(workspace); err != nil {
		t.Fatalf("collision should not error, got %v", err)
	}
	if !fileExists(filepath.Join(entry, "s.jsonl")) {
		t.Fatal("collision must leave the legacy dir untouched")
	}
	if !dirExists(filepath.Join(workspace, ".coconut", "sessions")) {
		t.Fatal("legacy root must remain when an entry could not move")
	}
}

func TestEnsureAgentDirSymlinkedAncestor(t *testing.T) {
	outside := t.TempDir()
	for _, tc := range []struct {
		name string
	}{
		{"symlinked .coconut"},
		{"symlinked agents"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ws := t.TempDir()
			// Build the layout relative to the workspace root.
			switch tc.name {
			case "symlinked .coconut":
				if err := os.Symlink(outside, filepath.Join(ws, ".coconut")); err != nil {
					t.Skipf("symlinks unavailable: %v", err)
				}
			case "symlinked agents":
				if err := os.MkdirAll(filepath.Join(ws, ".coconut"), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(outside, filepath.Join(ws, ".coconut", "agents")); err != nil {
					t.Skipf("symlinks unavailable: %v", err)
				}
			}

			if _, err := ensureAgentDir(ws, "primary"); !errors.Is(err, ErrContainment) {
				t.Fatalf("err = %v, want ErrContainment", err)
			}
			// Nothing written outside the workspace.
			if len(mustReadDir(t, outside)) != 0 {
				t.Fatal("ensureAgentDir wrote through a symlinked ancestor")
			}
			if _, err := os.Lstat(filepath.Join(outside, ".gitignore")); err == nil {
				t.Fatal(".gitignore written outside the workspace")
			}
		})
	}
}

func TestWriteSystemPromptSymlinkedAgents(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(workspace, ".coconut", "agents")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	if err := writeSystemPrompt(workspace, "bot", "Be terse."); !errors.Is(err, ErrContainment) {
		t.Fatalf("write: err = %v, want ErrContainment", err)
	}
	// Empty prompt (removal) is guarded by the same check.
	if err := writeSystemPrompt(workspace, "bot", ""); !errors.Is(err, ErrContainment) {
		t.Fatalf("remove: err = %v, want ErrContainment", err)
	}
	if len(mustReadDir(t, outside)) != 0 {
		t.Fatal("system prompt written through a symlinked agents dir")
	}
	// Happy path still works in a legitimate layout.
	if err := os.Remove(filepath.Join(workspace, ".coconut", "agents")); err != nil {
		t.Fatal(err)
	}
	if err := writeSystemPrompt(workspace, "bot", "Be terse."); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(systemPromptPath(workspace, "bot"))
	if err != nil || string(b) != "Be terse." {
		t.Fatalf("prompt not written: %q %v", b, err)
	}
}

func TestApplyPendingRenameSymlinkedAgents(t *testing.T) {
	workspace := t.TempDir()
	target := t.TempDir()
	oldDir := filepath.Join(target, "old-name")
	if err := os.MkdirAll(filepath.Join(oldDir, "sessions"), 0o755); err != nil {
		t.Fatal(err)
	}
	transcript := filepath.Join(oldDir, "sessions", "t.jsonl")
	if err := os.WriteFile(transcript, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(workspace, ".coconut", "agents")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	a := &agentState{Name: "New", PendingSlug: "new-name", LastSessionFile: transcript}
	if got := applyPendingRename(workspace, "old-name", a); got != "old-name" {
		t.Fatalf("symlinked agents root must cancel the move, got slug %q", got)
	}
	if a.LastSessionFile != transcript || !fileExists(transcript) {
		t.Fatal("state must be untouched on a cancelled move")
	}
	if !dirExists(oldDir) || len(mustReadDir(t, target)) != 1 {
		t.Fatal("agent dir must not move through the symlink")
	}
}

func TestAdoptLegacySessionFileSymlinkedDestination(t *testing.T) {
	workspace := t.TempDir()
	source := t.TempDir()
	target := t.TempDir()
	legacy := filepath.Join(source, "old.jsonl")
	if err := os.WriteFile(legacy, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(workspace, ".coconut", "agents")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	a := &agentState{Name: "Primary", LastSessionFile: legacy}
	adoptLegacySessionFile(workspace, "primary", a)
	if a.LastSessionFile != legacy {
		t.Fatal("state rewritten although the destination was not contained")
	}
	if !fileExists(legacy) {
		t.Fatal("source must not move into a symlinked destination")
	}
	if len(mustReadDir(t, target)) != 0 {
		t.Fatal("nothing may land in the symlink target")
	}
}

func TestScanAgentsSurfacesMigrationSkip(t *testing.T) {
	workspace := t.TempDir()
	victim := t.TempDir()
	if err := os.MkdirAll(filepath.Join(victim, "SecretDir"), 0o755); err != nil {
		t.Fatal(err)
	}
	coconut := filepath.Join(workspace, ".coconut")
	if err := os.MkdirAll(coconut, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, filepath.Join(coconut, "sessions")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = workspace
	engine.state.app.WorkspacePath = workspace

	agents := engine.scanAgentsLocked()
	if len(agents) != 0 {
		t.Fatalf("unexpected agents: %+v", agents)
	}
	// The skip is surfaced to the user.
	var payload protocol.NotificationPayload
	_, p, ok := collector.find(t, func(envType, name string, _ json.RawMessage) bool {
		return name == protocol.EvNotification
	})
	if !ok {
		t.Fatal("no notification emitted for the skipped migration")
	}
	if err := json.Unmarshal(p, &payload); err != nil || payload.Level != "warning" {
		t.Fatalf("notification payload wrong: %+v %v", payload, err)
	}
	// And the destructive payload never ran.
	if !dirExists(filepath.Join(victim, "SecretDir")) {
		t.Fatal("victim directory was moved — migration followed the symlink")
	}
}

func mustReadDir(t *testing.T, dir string) []os.DirEntry {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	return entries
}
