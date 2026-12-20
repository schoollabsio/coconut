package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

// Regression suite for #148: the show_content persistence path (both Mode A
// path+content and Mode B file snapshot) must never write — or dedupe-read —
// outside the workspace when a library component (.coconut,
// .coconut/agents/<slug>, content) is a symlink. The display channel stays
// ungated: an escape is an error (user notified) and the in-memory content
// doc still renders.

// hasLibraryError reports whether the collector saw an error-level
// "content library: …" notification.
func hasLibraryError(collector *envelopeCollector) func(string, string, json.RawMessage) bool {
	return func(envType, name string, payload json.RawMessage) bool {
		if name != protocol.EvNotification {
			return false
		}
		var p protocol.NotificationPayload
		if err := json.Unmarshal(payload, &p); err != nil {
			return false
		}
		return p.Level == "error" && strings.Contains(p.Message, "content library")
	}
}

func dirEmpty(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("expected %s to be untouched, got %v", dir, names)
	}
}

// Unit tests for the containment guard itself.
func TestContentRootFor(t *testing.T) {
	// Real tree (partially missing): the guard creates the missing levels
	// and hands back a usable, contained handle.
	workspace := t.TempDir()
	root, err := contentRootFor(workspace, "bot")
	if err != nil {
		t.Fatalf("contentRootFor: %v", err)
	}
	if err := writeContentEntry(root, "report.md", "# R"); err != nil {
		t.Fatalf("writeContentEntry: %v", err)
	}
	_ = root.Close()
	data, err := os.ReadFile(filepath.Join(contentDirFor(workspace, "bot"), "report.md"))
	if err != nil || string(data) != "# R" {
		t.Fatalf("entry not in the library dir: %q %v", data, err)
	}

	// A traversal-shaped slug is rejected outright.
	if _, err := contentRootFor(workspace, "../evil"); err == nil {
		t.Fatal("traversal slug should be rejected")
	}
	if _, err := contentRootFor(workspace, "nested/slug"); err == nil {
		t.Fatal("separator slug should be rejected")
	}

	// Each symlinked component is rejected.
	for _, comp := range []string{".coconut", ".coconut/agents/bot", ".coconut/agents/bot/content"} {
		ws := t.TempDir()
		outside := t.TempDir()
		full := filepath.Join(ws, filepath.FromSlash(comp))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, full); err != nil {
			t.Fatal(err)
		}
		if _, err := contentRootFor(ws, "bot"); err == nil {
			t.Fatalf("symlinked %s should be rejected", comp)
		}
		dirEmpty(t, outside)
	}
}

// Mode A (path+content) with a symlinked content dir: the write fails closed
// (error notified, nothing lands outside the workspace) but the doc still
// renders in memory.
func TestPromoteShowContentSymlinkedContentDirModeA(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut", "agents", "bot"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(workspace, ".coconut", "agents", "bot", "content")); err != nil {
		t.Fatal(err)
	}
	engine, collector := bareContentEngine(t, workspace, "bot")

	engine.promoteShowContent(toolStartInfo{Path: "report.md", Content: "# Report", Format: "markdown"})

	dirEmpty(t, outside)
	if _, _, ok := collector.find(t, hasLibraryError(collector)); !ok {
		t.Fatal("expected a content library error notification")
	}
	// Best-effort display semantics preserved: the doc still renders.
	doc := engine.state.content
	if doc == nil || doc.Path != "report.md" || doc.Content != "# Report" {
		t.Fatalf("content doc should still render, got %+v", doc)
	}
}

// Mode B (file snapshot) with a symlinked content dir: neither the dedupe
// scan nor the snapshot write touches the outside dir; the doc still renders.
func TestPromoteShowContentSymlinkedContentDirModeB(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	// A same-named file waiting outside the library: the dedupe scan must
	// not read it (it decides reuse/dedupe from library contents only).
	if err := os.WriteFile(filepath.Join(outside, "PLAN.md"), []byte("outside bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(workspace, "PLAN.md")
	if err := os.WriteFile(src, []byte("# Plan"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut", "agents", "bot"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(workspace, ".coconut", "agents", "bot", "content")); err != nil {
		t.Fatal(err)
	}
	engine, collector := bareContentEngine(t, workspace, "bot")

	engine.promoteShowContent(toolStartInfo{File: "PLAN.md"})

	// Nothing written outside; the outside file untouched (not clobbered,
	// and the snapshot did not land there).
	entries, err := os.ReadDir(outside)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "PLAN.md" {
		t.Fatalf("outside dir changed: %v", entries)
	}
	data, err := os.ReadFile(filepath.Join(outside, "PLAN.md"))
	if err != nil || string(data) != "outside bytes" {
		t.Fatalf("outside file was read/written through the symlink: %q %v", data, err)
	}
	if _, _, ok := collector.find(t, hasLibraryError(collector)); !ok {
		t.Fatal("expected a content library error notification")
	}
	doc := engine.state.content
	if doc == nil || doc.Path != "PLAN.md" || doc.SourcePath != "PLAN.md" || doc.Content != "# Plan" {
		t.Fatalf("content doc should still render, got %+v", doc)
	}
}

// Ancestor components (.coconut, .coconut/agents/<slug>) symlinked outside
// the workspace: same fail-closed behavior, for both promote modes.
func TestPromoteShowContentSymlinkedAncestor(t *testing.T) {
	cases := []struct{ name, symlinkPath string }{
		{"coconut-dir", ".coconut"},
		{"agent-dir", filepath.Join(".coconut", "agents", "bot")},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			workspace := t.TempDir()
			outside := t.TempDir()
			full := filepath.Join(workspace, filepath.FromSlash(c.symlinkPath))
			if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outside, full); err != nil {
				t.Fatal(err)
			}
			engine, collector := bareContentEngine(t, workspace, "bot")

			// Mode A.
			engine.promoteShowContent(toolStartInfo{Path: "report.md", Content: "# Report", Format: "markdown"})
			dirEmpty(t, outside)
			if _, _, ok := collector.find(t, hasLibraryError(collector)); !ok {
				t.Fatal("mode A: expected a content library error notification")
			}

			// Mode B.
			src := filepath.Join(workspace, "PLAN.md")
			if err := os.WriteFile(src, []byte("# Plan"), 0o644); err != nil {
				t.Fatal(err)
			}
			engine.promoteShowContent(toolStartInfo{File: "PLAN.md"})
			dirEmpty(t, outside)
			if _, _, ok := collector.find(t, hasLibraryError(collector)); !ok {
				t.Fatal("mode B: expected a content library error notification")
			}
		})
	}
}

// A real (non-symlink) tree keeps working: persist, same-name overwrite, and
// Mode B dedupe all still behave as before (name identity, mtime float).
func TestContentGuardRealDirHappyPath(t *testing.T) {
	workspace := t.TempDir()
	engine, _ := bareContentEngine(t, workspace, "bot")

	engine.promoteShowContent(toolStartInfo{Path: "report.md", Content: "# V1", Format: "markdown"})
	engine.promoteShowContent(toolStartInfo{Path: "report.md", Content: "# V2", Format: "markdown"})
	data, err := os.ReadFile(filepath.Join(contentDirFor(workspace, "bot"), "report.md"))
	if err != nil || string(data) != "# V2" {
		t.Fatalf("overwrite broken: %q %v", data, err)
	}
	if n := len(engine.scanContentLibraryLocked()); n != 1 {
		t.Fatalf("overwrite should keep name identity, got %d entries", n)
	}

	// Mode B dedupe through the guarded root still works.
	srcA := filepath.Join(workspace, "a", "NOTE.md")
	srcB := filepath.Join(workspace, "b", "NOTE.md")
	for p, c := range map[string]string{srcA: "# A", srcB: "# B"} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(c), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	engine.promoteShowContent(toolStartInfo{File: "a/NOTE.md"})
	engine.promoteShowContent(toolStartInfo{File: "b/NOTE.md"})
	if engine.state.content.Path != "NOTE-2.md" {
		t.Fatalf("dedupe = %q, want NOTE-2.md", engine.state.content.Path)
	}
	// No stray tmp files left behind; exactly the three persisted entries.
	entries := engine.scanContentLibraryLocked()
	if len(entries) != 3 {
		t.Fatalf("expected 3 library entries, got %d", len(entries))
	}
	for _, ent := range entries {
		if strings.HasSuffix(ent.Name, ".tmp") {
			t.Fatalf("stray tmp file left in the library: %q", ent.Name)
		}
	}
}
