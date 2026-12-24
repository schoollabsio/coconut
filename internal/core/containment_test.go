package core

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/jschool/coconut/internal/bundled"
	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Issue #147: containment guards. Every workspace-derived move/write must
// fail closed (typed *containmentError / errors.Is(err, ErrNotContained))
// when a symlinked component or a lexical escape would carry it outside the
// resolved workspace. The payloads below are classified attack layouts, not
// executed against anything outside the test's own temp dirs.
// ---------------------------------------------------------------------------

func TestMigrateLegacyLayoutSymlinkedSessionsRoot(t *testing.T) {
	workspace := t.TempDir()
	victim := t.TempDir() // stands in for an external tree (e.g. $HOME)
	secret := filepath.Join(victim, "SecretDir")
	if err := os.MkdirAll(secret, 0o755); err != nil {
		t.Fatal(err)
	}
	secretFile := filepath.Join(secret, "file.txt")
	if err := os.WriteFile(secretFile, []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, filepath.Join(workspace, ".coconut", "sessions")); err != nil {
		t.Fatal(err)
	}

	err := migrateLegacyLayout(workspace)
	if err == nil || !errors.Is(err, ErrNotContained) {
		t.Fatalf("symlinked legacy root must fail closed, got %v", err)
	}
	// The victim tree is unchanged: no directory was moved out of it.
	if !bundled.RegularFile(secretFile) {
		t.Fatal("external directory was moved out of the victim tree")
	}
	if dirExists(filepath.Join(workspace, ".coconut", "agents")) {
		t.Fatal("no agents dir should be created on a skipped migration")
	}
	// The symlink itself is intact (removal of a symlinked legacy root is
	// never part of a migration).
	if info, lerr := os.Lstat(filepath.Join(workspace, ".coconut", "sessions")); lerr != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatal("symlinked legacy root must not be removed or replaced")
	}
}

func TestMigrateLegacyLayoutSymlinkedCoconut(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	// The external tree carries a real-looking legacy layout.
	legacy := filepath.Join(outside, "sessions", "primary")
	if err := os.MkdirAll(legacy, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacy, "s.jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(workspace, ".coconut")); err != nil {
		t.Fatal(err)
	}

	err := migrateLegacyLayout(workspace)
	if err == nil || !errors.Is(err, ErrNotContained) {
		t.Fatalf("symlinked .coconut must fail closed, got %v", err)
	}
	if !bundled.RegularFile(filepath.Join(legacy, "s.jsonl")) {
		t.Fatal("external legacy session was moved")
	}
	if dirExists(filepath.Join(workspace, ".coconut", "agents")) {
		t.Fatal("nothing should be created inside the symlink target")
	}
}

func TestMigrateLegacyLayoutSymlinkedAgentsAllOrNothing(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	coconut := filepath.Join(workspace, ".coconut")
	if err := os.MkdirAll(filepath.Join(coconut, "sessions", "one"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(coconut, "sessions", "two"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(coconut, "sessions", "one", "a.jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(coconut, "sessions", "two", "b.jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(coconut, "agents")); err != nil {
		t.Fatal(err)
	}

	err := migrateLegacyLayout(workspace)
	if err == nil || !errors.Is(err, ErrNotContained) {
		t.Fatalf("symlinked .coconut/agents must fail closed, got %v", err)
	}
	// All-or-nothing: NEITHER legacy entry moved, both are still in place,
	// the legacy root is untouched, and nothing appeared outside.
	for _, name := range []string{"one", "two"} {
		if !bundled.RegularFile(filepath.Join(coconut, "sessions", name, map[string]string{"one": "a.jsonl", "two": "b.jsonl"}[name])) {
			t.Fatalf("legacy entry %q moved despite the skipped migration", name)
		}
		if dirExists(filepath.Join(coconut, "agents", name)) {
			t.Fatalf("entry %q was partially migrated", name)
		}
	}
	ents, _ := os.ReadDir(outside)
	if len(ents) != 0 {
		t.Fatalf("something was written outside the workspace: %+v", ents)
	}
}

func TestMigrateLegacyLayoutNoLegacyLayoutIsSilent(t *testing.T) {
	// No .coconut at all → nothing to migrate, no error, no notification
	// noise (existing behavior preserved).
	if err := migrateLegacyLayout(t.TempDir()); err != nil {
		t.Fatalf("missing .coconut should be a silent no-op, got %v", err)
	}
	// .coconut present but no legacy sessions dir → same.
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := migrateLegacyLayout(workspace); err != nil {
		t.Fatalf("missing legacy sessions dir should be a silent no-op, got %v", err)
	}
}

func TestEnsureAgentDirFailsClosed(t *testing.T) {
	t.Run("symlinked .coconut", func(t *testing.T) {
		workspace := t.TempDir()
		outside := t.TempDir()
		if err := os.Symlink(outside, filepath.Join(workspace, ".coconut")); err != nil {
			t.Fatal(err)
		}
		_, err := ensureAgentDir(workspace, "primary")
		if err == nil || !errors.Is(err, ErrNotContained) {
			t.Fatalf("expected typed containment error, got %v", err)
		}
		ents, _ := os.ReadDir(outside)
		if len(ents) != 0 {
			t.Fatalf("nothing may be written outside the workspace: %+v", ents)
		}
	})

	t.Run("symlinked .coconut/agents", func(t *testing.T) {
		workspace := t.TempDir()
		outside := t.TempDir()
		if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(workspace, ".coconut", "agents")); err != nil {
			t.Fatal(err)
		}
		_, err := ensureAgentDir(workspace, "primary")
		if err == nil || !errors.Is(err, ErrNotContained) {
			t.Fatalf("expected typed containment error, got %v", err)
		}
		ents, _ := os.ReadDir(outside)
		if len(ents) != 0 {
			t.Fatalf("nothing may be written outside the workspace: %+v", ents)
		}
		if dirExists(filepath.Join(workspace, ".coconut", ".gitignore")) {
			// .gitignore is inside the workspace; still, nothing should be
			// written at all once containment fails.
			t.Fatal("no writes at all should happen after a containment failure")
		}
	})
}

func TestWriteSystemPromptFailsClosed(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(workspace, ".coconut")); err != nil {
		t.Fatal(err)
	}
	err := writeSystemPrompt(workspace, "primary", "Be terse.")
	if err == nil || !errors.Is(err, ErrNotContained) {
		t.Fatalf("expected typed containment error, got %v", err)
	}
	ents, _ := os.ReadDir(outside)
	if len(ents) != 0 {
		t.Fatalf("no file may appear outside the workspace: %+v", ents)
	}
}

func TestApplyPendingRenameFailsClosed(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	// The symlinked agents dir exposes a real agent dir in the external tree.
	oldExternal := filepath.Join(outside, "old-name")
	if err := os.MkdirAll(filepath.Join(oldExternal, "sessions"), 0o755); err != nil {
		t.Fatal(err)
	}
	transcript := filepath.Join(oldExternal, "sessions", "t.jsonl")
	if err := os.WriteFile(transcript, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(workspace, ".coconut", "agents")); err != nil {
		t.Fatal(err)
	}

	a := &agentState{Name: "New Name", PendingSlug: "new-name", LastSessionFile: transcript}
	got, err := applyPendingRename(workspace, "old-name", a)
	if err == nil || !errors.Is(err, ErrNotContained) {
		t.Fatalf("expected typed containment error, got %v", err)
	}
	if got != "old-name" {
		t.Fatalf("move must be cancelled, effective slug = %q", got)
	}
	// State left untouched.
	if a.LastSessionFile != transcript || !bundled.RegularFile(transcript) {
		t.Fatal("transcript must stay put on a cancelled rename")
	}
	if dirExists(filepath.Join(outside, "new-name")) {
		t.Fatal("no directory may move inside the symlink target")
	}
}

func TestAdoptLegacySessionFileFailsClosed(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	// External tree with a sessions dir that a symlinked .coconut/agents
	// would expose as the adoption destination.
	if err := os.MkdirAll(filepath.Join(outside, "primary", "sessions"), 0o755); err != nil {
		t.Fatal(err)
	}
	legacyDir := t.TempDir()
	legacy := filepath.Join(legacyDir, "old.jsonl")
	if err := os.WriteFile(legacy, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(workspace, ".coconut", "agents")); err != nil {
		t.Fatal(err)
	}

	a := &agentState{Name: "Primary", LastSessionFile: legacy}
	err := adoptLegacySessionFile(workspace, "primary", a)
	if err == nil || !errors.Is(err, ErrNotContained) {
		t.Fatalf("expected typed containment error, got %v", err)
	}
	if a.LastSessionFile != legacy {
		t.Fatal("state must be untouched on a cancelled adoption")
	}
	if !bundled.RegularFile(legacy) {
		t.Fatal("original file must stay where it is")
	}
	if bundled.RegularFile(filepath.Join(outside, "primary", "sessions", "old.jsonl")) {
		t.Fatal("nothing may be moved inside the symlink target")
	}
}

func TestAdoptLegacySessionFileRejectsInWorkspaceSymlink(t *testing.T) {
	// A symlink that points back INSIDE the workspace is still rejected:
	// the Lstat walk checks every component, not just the final escape.
	workspace := t.TempDir()
	realDir := filepath.Join(workspace, "elsewhere")
	if err := os.MkdirAll(filepath.Join(realDir, "primary", "sessions"), 0o755); err != nil {
		t.Fatal(err)
	}
	legacyDir := t.TempDir()
	legacy := filepath.Join(legacyDir, "old.jsonl")
	if err := os.WriteFile(legacy, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realDir, filepath.Join(workspace, ".coconut", "agents")); err != nil {
		t.Fatal(err)
	}
	a := &agentState{LastSessionFile: legacy}
	if err := adoptLegacySessionFile(workspace, "primary", a); err == nil || !errors.Is(err, ErrNotContained) {
		t.Fatalf("in-workspace symlink component must still fail closed, got %v", err)
	}
	if !bundled.RegularFile(legacy) {
		t.Fatal("original file must stay where it is")
	}
}

func TestResolveContainedLexicalEscape(t *testing.T) {
	w, err := resolveWorkspaceRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	bad := filepath.Join(w.raw, ".coconut", "..", "..", "etc")
	if _, err := w.resolveContained(bad); err == nil || !errors.Is(err, ErrNotContained) {
		t.Fatalf("lexical escape must fail closed, got %v", err)
	}
}

func TestEnsureWorkspaceLayoutLockedSymlinkedSessionsSurfacesSkip(t *testing.T) {
	workspace := t.TempDir()
	victim := t.TempDir()
	secret := filepath.Join(victim, "SecretDir")
	if err := os.MkdirAll(secret, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, filepath.Join(workspace, ".coconut", "sessions")); err != nil {
		t.Fatal(err)
	}

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = workspace

	// The migration runs at the lifecycle point (issue #223), not in the scan.
	engine.ensureWorkspaceLayoutLocked()

	agents := engine.scanAgentsLocked()
	if len(agents) != 0 {
		t.Fatalf("no agents should be discovered, got %+v", agents)
	}
	// The skip is surfaced to the user as a warning notification event.
	if _, payload, ok := collector.find(t, func(envType, name string, _ json.RawMessage) bool {
		return envType == "event" && name == protocol.EvNotification
	}); !ok {
		t.Fatal("migration skip must be surfaced via a notification event")
	} else {
		var n protocol.NotificationPayload
		if err := json.Unmarshal(payload, &n); err != nil || n.Level != "warning" || n.Message == "" {
			t.Fatalf("notification payload wrong: %s (%v)", payload, err)
		}
	}
	// /victim is unchanged: no directory moves happened.
	if !dirExists(secret) {
		t.Fatal("external directory was moved out of the victim tree")
	}
	if dirExists(filepath.Join(workspace, ".coconut", "agents")) {
		t.Fatal("no agents dir should be created on a skipped migration")
	}
	// The symlink itself is intact (removal of a symlinked legacy root is
	// never part of a migration).
	if info, lerr := os.Lstat(filepath.Join(workspace, ".coconut", "sessions")); lerr != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatal("symlinked legacy root must not be removed or replaced")
	}
}
