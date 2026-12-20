package core

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// #147 containment guards. NOTE: no destructive payload is executed against
// any real user path — every "victim" tree here is a fresh t.TempDir() owned
// by the test; the assertions verify the fix PREVENTS moves/writes into it.
// ---------------------------------------------------------------------------

// requireContainmentError asserts err is a *ContainmentError.
func requireContainmentError(t *testing.T, err error, what string) {
	t.Helper()
	var ce *ContainmentError
	if !errors.As(err, &ce) {
		t.Fatalf("%s: expected *ContainmentError, got %v", what, err)
	}
}

func TestResolveContainedLegitimate(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut", "agents", "bot", "sessions"), 0o755); err != nil {
		t.Fatal(err)
	}
	got, err := resolveContained(workspace, sessionsDirFor(workspace, "bot"))
	if err != nil {
		t.Fatalf("legitimate path rejected: %v", err)
	}
	if got != sessionsDirFor(workspace, "bot") {
		t.Fatalf("resolved path = %q", got)
	}
	// Missing trailing components are fine (fresh agent dirs).
	if _, err := resolveContained(workspace, agentDirFor(workspace, "fresh")); err != nil {
		t.Fatalf("missing-but-contained path rejected: %v", err)
	}
}

func TestResolveContainedSymlinkComponent(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(workspace, ".coconut", "agents")); err != nil {
		t.Fatal(err)
	}
	_, err := resolveContained(workspace, agentDirFor(workspace, "bot"))
	requireContainmentError(t, err, "symlinked agents ancestor")
}

func TestResolveContainedEscape(t *testing.T) {
	workspace := t.TempDir()
	_, err := resolveContained(workspace, filepath.Join(workspace, "..", "evil"))
	requireContainmentError(t, err, "lexical escape")
}

func TestVerifyContainedDirRequiresRealDir(t *testing.T) {
	workspace := t.TempDir()
	f := filepath.Join(workspace, "file")
	if err := os.WriteFile(f, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := verifyContainedDir(workspace, f)
	requireContainmentError(t, err, "file is not a directory")
}

func TestMigrateLegacyLayoutSymlinkedSessionsRoot(t *testing.T) {
	workspace := t.TempDir()
	victim := t.TempDir() // stands in for an external directory (e.g. ~)
	secret := filepath.Join(victim, "SecretDir")
	if err := os.MkdirAll(secret, 0o755); err != nil {
		t.Fatal(err)
	}
	secretFile := filepath.Join(secret, "data.jsonl")
	if err := os.WriteFile(secretFile, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	coconut := filepath.Join(workspace, ".coconut")
	if err := os.MkdirAll(coconut, 0o755); err != nil {
		t.Fatal(err)
	}
	// ws/.coconut/sessions -> victim: the exact layout from the issue.
	if err := os.Symlink(victim, filepath.Join(coconut, "sessions")); err != nil {
		t.Fatal(err)
	}

	err := migrateLegacyLayout(workspace)
	requireContainmentError(t, err, "symlinked sessions root")

	// Nothing moved: victim is untouched and the symlink itself survives.
	if !dirExists(secret) || !fileExists(secretFile) {
		t.Fatal("external directory was moved into the workspace")
	}
	if dirExists(filepath.Join(coconut, "agents")) {
		t.Fatal("agents dir must not be created by a skipped migration")
	}
	fi, err := os.Lstat(filepath.Join(coconut, "sessions"))
	if err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatal("legacy symlink was modified by a skipped migration")
	}
}

func TestMigrateLegacyLayoutSymlinkedCoconut(t *testing.T) {
	workspace := t.TempDir()
	ext := t.TempDir() // symlink target holding a legacy sessions tree
	secret := filepath.Join(ext, "sessions", "SecretDir")
	if err := os.MkdirAll(secret, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(secret, "data.jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(ext, filepath.Join(workspace, ".coconut")); err != nil {
		t.Fatal(err)
	}

	err := migrateLegacyLayout(workspace)
	requireContainmentError(t, err, "symlinked .coconut")

	if !dirExists(secret) {
		t.Fatal("external tree was moved")
	}
}

func TestMigrateLegacyLayoutSymlinkedAgents(t *testing.T) {
	workspace := t.TempDir()
	ext := t.TempDir() // symlink target for .coconut/agents
	coconut := filepath.Join(workspace, ".coconut")
	old := filepath.Join(coconut, "sessions", "primary")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "s.jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(ext, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(ext, filepath.Join(coconut, "agents")); err != nil {
		t.Fatal(err)
	}

	err := migrateLegacyLayout(workspace)
	requireContainmentError(t, err, "symlinked agents root")

	// All-or-nothing: the legitimate legacy entry was NOT moved, the legacy
	// root was NOT removed, and nothing landed in the symlink target.
	if !fileExists(filepath.Join(old, "s.jsonl")) {
		t.Fatal("legacy session moved despite symlinked agents root")
	}
	if !dirExists(filepath.Join(coconut, "sessions")) {
		t.Fatal("legacy root removed despite skipped migration")
	}
	if dirExists(filepath.Join(ext, "primary")) {
		t.Fatal("entry moved into symlinked agents target")
	}
}

func TestMigrateLegacyLayoutNoLegacyIsSilentNoop(t *testing.T) {
	workspace := t.TempDir()
	// Fresh workspace: no .coconut at all → no-op, no error (existing
	// semantics preserved: nothing to migrate is not a surfaced skip).
	if err := migrateLegacyLayout(workspace); err != nil {
		t.Fatalf("fresh workspace should be a silent no-op, got %v", err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := migrateLegacyLayout(workspace); err != nil {
		t.Fatalf(".coconut without legacy sessions should be a silent no-op, got %v", err)
	}
}

func TestMigrateLegacyLayoutMissingAgentsRootStillMigrates(t *testing.T) {
	workspace := t.TempDir()
	old := filepath.Join(workspace, ".coconut", "sessions", "primary")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "s.jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// No .coconut/agents on disk: the migration creates it, as before.
	if err := migrateLegacyLayout(workspace); err != nil {
		t.Fatalf("missing agents root must not block migration: %v", err)
	}
	if !fileExists(filepath.Join(sessionsDirFor(workspace, "primary"), "s.jsonl")) {
		t.Fatal("legacy session not migrated")
	}
}

func TestEnsureAgentDirSymlinkedCoconut(t *testing.T) {
	workspace := t.TempDir()
	ext := t.TempDir()
	if err := os.Symlink(ext, filepath.Join(workspace, ".coconut")); err != nil {
		t.Fatal(err)
	}
	_, err := ensureAgentDir(workspace, "primary")
	requireContainmentError(t, err, "symlinked .coconut")
	if _, err := os.Stat(filepath.Join(ext, "primary")); !os.IsNotExist(err) {
		t.Fatal("sessions dir created outside the workspace")
	}
	if _, err := os.Stat(filepath.Join(ext, ".gitignore")); !os.IsNotExist(err) {
		t.Fatal(".gitignore written outside the workspace")
	}
}

func TestEnsureAgentDirSymlinkedSessionsDir(t *testing.T) {
	workspace := t.TempDir()
	ext := t.TempDir()
	agentDir := filepath.Join(workspace, ".coconut", "agents", "primary")
	if err := os.MkdirAll(agentDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(ext, filepath.Join(agentDir, "sessions")); err != nil {
		t.Fatal(err)
	}
	_, err := ensureAgentDir(workspace, "primary")
	requireContainmentError(t, err, "symlinked sessions dir")
	if _, err := os.Stat(filepath.Join(ext, ".gitignore")); !os.IsNotExist(err) {
		t.Fatal("write escaped through symlinked sessions dir")
	}
}

func TestWriteSystemPromptSymlinkedAgents(t *testing.T) {
	workspace := t.TempDir()
	ext := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(ext, filepath.Join(workspace, ".coconut", "agents")); err != nil {
		t.Fatal(err)
	}
	err := writeSystemPrompt(workspace, "bot", "Be terse.")
	requireContainmentError(t, err, "symlinked agents root")
	if _, err := os.Stat(filepath.Join(ext, "bot", "system-prompt.md")); !os.IsNotExist(err) {
		t.Fatal("system prompt written outside the workspace")
	}
	if _, err := os.Stat(filepath.Join(ext, "bot")); !os.IsNotExist(err) {
		t.Fatal("agent dir created outside the workspace")
	}
}

func TestApplyPendingRenameSymlinkedAgents(t *testing.T) {
	workspace := t.TempDir()
	ext := t.TempDir() // symlink target standing in for the moved-to location
	coconut := filepath.Join(workspace, ".coconut")
	if err := os.MkdirAll(coconut, 0o755); err != nil {
		t.Fatal(err)
	}
	// Symlinked .coconut/agents: existing agent data lives in the target.
	if err := os.Symlink(ext, filepath.Join(coconut, "agents")); err != nil {
		t.Fatal(err)
	}
	oldDir := filepath.Join(ext, "old-name")
	transcript := filepath.Join(oldDir, "sessions", "t.jsonl")
	if err := os.MkdirAll(filepath.Dir(transcript), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(transcript, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	a := &agentState{Name: "New Name", PendingSlug: "new-name", LastSessionFile: transcript}

	got := applyPendingRename(workspace, "old-name", a)

	if got != "old-name" {
		t.Fatalf("escape must cancel the move (keep old slug), got %q", got)
	}
	if a.PendingSlug != "" {
		t.Fatal("pending slug not cleared")
	}
	if a.LastSessionFile != transcript {
		t.Fatalf("state rewritten on cancelled move: %q", a.LastSessionFile)
	}
	if dirExists(filepath.Join(ext, "new-name")) {
		t.Fatal("agent dir moved into symlinked agents target")
	}
}

func TestAdoptLegacySessionFileSymlinkedAgents(t *testing.T) {
	workspace := t.TempDir()
	ext := t.TempDir()
	legacy := filepath.Join(ext, "legacy", "old.jsonl")
	if err := os.MkdirAll(filepath.Dir(legacy), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacy, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	coconut := filepath.Join(workspace, ".coconut")
	if err := os.MkdirAll(coconut, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(ext, filepath.Join(coconut, "agents")); err != nil {
		t.Fatal(err)
	}
	// Source lives OUTSIDE on purpose (that is the designed adoption case);
	// the DESTINATION must be the containment boundary.
	a := &agentState{Name: "Primary", LastSessionFile: legacy}
	adoptLegacySessionFile(workspace, "primary", a)

	if !fileExists(legacy) {
		t.Fatal("transcript moved despite escaping destination")
	}
	if a.LastSessionFile != legacy {
		t.Fatalf("state rewritten on cancelled adoption: %q", a.LastSessionFile)
	}
	if fileExists(filepath.Join(ext, "primary", "old.jsonl")) {
		t.Fatal("transcript adopted into symlinked agents target")
	}
}

func TestAdoptLegacySessionFileDotDotBasename(t *testing.T) {
	workspace := t.TempDir()
	if _, err := ensureAgentDir(workspace, "primary"); err != nil {
		t.Fatal(err)
	}
	// A basename of ".." must never be allowed to form the destination,
	// even if the source path stat's as a file (defensive: fileExists
	// rejects directories, but the guard is independent of that).
	a := &agentState{LastSessionFile: filepath.Join(workspace, "..", "..")}
	if _, err := os.Lstat(a.LastSessionFile); err != nil {
		t.Skip("path not statable on this system")
	}
	adoptLegacySessionFile(workspace, "primary", a)
	if a.LastSessionFile != filepath.Join(workspace, "..", "..") {
		t.Fatal("destination formed from '..' basename")
	}
}

// scanAgentsLocked must surface a skipped (unsafe-layout) migration to the
// user via a notification, while still moving nothing.
func TestScanAgentsNotifiesOnSymlinkedSessions(t *testing.T) {
	workspace := t.TempDir()
	victim := t.TempDir()
	secret := filepath.Join(victim, "SecretDir")
	if err := os.MkdirAll(secret, 0o755); err != nil {
		t.Fatal(err)
	}
	coconut := filepath.Join(workspace, ".coconut")
	if err := os.MkdirAll(coconut, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, filepath.Join(coconut, "sessions")); err != nil {
		t.Fatal(err)
	}

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = workspace
	engine.state.app.WorkspacePath = workspace

	engine.scanAgentsLocked()

	if _, _, ok := collector.find(t, func(envType, name string, raw json.RawMessage) bool {
		if envType != "event" || name != protocol.EvNotification {
			return false
		}
		var n protocol.NotificationPayload
		_ = json.Unmarshal(raw, &n)
		return strings.Contains(n.Message, "migration skipped")
	}); !ok {
		t.Fatal("skipped migration was not surfaced to the user")
	}
	if !dirExists(secret) {
		t.Fatal("opening the workspace moved a directory out of the symlinked root")
	}
}
