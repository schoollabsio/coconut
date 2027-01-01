package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// #148: show_content persistence containment.
//
// The workspace is untrusted input; a workspace can point .coconut,
// .coconut/agents, .coconut/agents/<slug>, or .../content at a directory
// outside the workspace via symlinks. The persistence path (and the Mode B
// dedupe read on the same library path) must refuse such layouts: nothing is
// written (or read) outside the workspace, the refusal is surfaced as an
// error, and the in-memory content doc still renders — display stays
// ungated and best-effort.
//
// These tests *create* symlinks pointing at test-owned temp dirs or at
// other paths inside the workspace, and assert nothing lands outside the
// guard; existing workspace files are only asserted unchanged, never
// destroyed.
// ---------------------------------------------------------------------------

// symlinkOrSkip creates old → new… (target, link) or skips on platforms
// where symlink creation is unavailable (e.g. unprivileged Windows).
func symlinkOrSkip(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlink creation unavailable: %v", err)
	}
}

// listNames returns the entries of dir (flat names), or nil when unreadable.
func listNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	out := make([]string, 0, len(entries))
	for _, ent := range entries {
		out = append(out, ent.Name())
	}
	return out
}

// walkNames returns every path under root, relative to root.
func walkNames(t *testing.T, root string) []string {
	t.Helper()
	var out []string
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if rel, relErr := filepath.Rel(root, p); relErr == nil && rel != "." {
			out = append(out, rel)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", root, err)
	}
	return out
}

// requireContentError asserts an error notification about the content
// library was emitted and returns its message.
func requireContentError(t *testing.T, collector *envelopeCollector) string {
	t.Helper()
	_, payload, ok := collector.find(t, func(envType, name string, raw json.RawMessage) bool {
		if !isEvent(protocol.EvNotification)(envType, name, raw) {
			return false
		}
		var p protocol.NotificationPayload
		if json.Unmarshal(raw, &p) != nil {
			return false
		}
		return p.Level == "error" && strings.Contains(p.Message, "content library")
	})
	if !ok {
		t.Fatal("expected a content library error notification")
	}
	var p protocol.NotificationPayload
	_ = json.Unmarshal(payload, &p)
	return p.Message
}

// assertNoTmpFiles asserts no leftover tmp files anywhere under root.
func assertNoTmpFiles(t *testing.T, root string) {
	t.Helper()
	for _, p := range walkNames(t, root) {
		if strings.HasSuffix(p, ".tmp") {
			t.Fatalf("leftover tmp file under workspace: %s", p)
		}
	}
}

// Mode A with a symlinked content dir: the write is refused, an error is
// notified, nothing lands in the symlink target, and the doc still renders.
func TestShowContentSymlinkedContentDirModeA(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	// Create the full real chain down to the parent of the symlinked
	// component: os.Symlink fails with ENOENT if the link's parent is missing.
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut", "agents", "bot"), 0o755); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, outside, filepath.Join(workspace, ".coconut", "agents", "bot", "content"))

	engine, collector := bareContentEngine(t, workspace, "bot")
	engine.promoteShowContent(toolStartInfo{Path: "report.md", Content: "# Hi"})

	requireContentError(t, collector)
	if names := listNames(t, outside); len(names) != 0 {
		t.Fatalf("wrote outside the workspace: %v", names)
	}
	assertNoTmpFiles(t, workspace)
	// Display preserved: the doc is in memory and content.updated fired.
	doc := engine.state.content
	if doc == nil || doc.Path != "report.md" || doc.Content != "# Hi" {
		t.Fatalf("content doc = %+v", doc)
	}
	if _, _, ok := collector.find(t, isEvent(protocol.EvContentUpdated)); !ok {
		t.Fatal("content.updated not emitted")
	}
}

// Mode B with a symlinked content dir: neither the dedupe read nor the
// snapshot write may touch the symlink target; error notified, doc renders.
func TestShowContentSymlinkedContentDirModeB(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	// Create the full real chain down to the parent of the symlinked
	// component: os.Symlink fails with ENOENT if the link's parent is missing.
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut", "agents", "bot"), 0o755); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, outside, filepath.Join(workspace, ".coconut", "agents", "bot", "content"))
	src := filepath.Join(workspace, "PLAN.md")
	if err := os.WriteFile(src, []byte("# Plan"), 0o644); err != nil {
		t.Fatal(err)
	}

	engine, collector := bareContentEngine(t, workspace, "bot")
	engine.promoteShowContent(toolStartInfo{File: "PLAN.md"})

	requireContentError(t, collector)
	if names := listNames(t, outside); len(names) != 0 {
		t.Fatalf("wrote outside the workspace: %v", names)
	}
	assertNoTmpFiles(t, workspace)
	doc := engine.state.content
	if doc == nil || doc.Path != "PLAN.md" || doc.SourcePath != "PLAN.md" || doc.Content != "# Plan" {
		t.Fatalf("content doc = %+v", doc)
	}
	if _, _, ok := collector.find(t, isEvent(protocol.EvContentUpdated)); !ok {
		t.Fatal("content.updated not emitted")
	}
}

// Every ancestor component of the library path, when symlinked, is refused
// the same way: .coconut, .coconut/agents, and .coconut/agents/<slug>.
func TestShowContentSymlinkedAncestorComponents(t *testing.T) {
	cases := []struct {
		name    string
		replace string // component path under the workspace to replace with a symlink
	}{
		{".coconut", ".coconut"},
		{".coconut/agents", filepath.Join(".coconut", "agents")},
		{".coconut/agents/<slug>", filepath.Join(".coconut", "agents", "bot")},
	}
	for _, tc := range cases {
		for _, mode := range []string{"A", "B"} {
			t.Run(tc.name+"/mode-"+mode, func(t *testing.T) {
				workspace := t.TempDir()
				outside := t.TempDir()
				// Real chain down to the parent of the replaced component.
				parent := filepath.Join(workspace, filepath.Dir(tc.replace))
				if err := os.MkdirAll(parent, 0o755); err != nil {
					t.Fatal(err)
				}
				symlinkOrSkip(t, outside, filepath.Join(workspace, tc.replace))
				src := filepath.Join(workspace, "PLAN.md")
				if err := os.WriteFile(src, []byte("# Plan"), 0o644); err != nil {
					t.Fatal(err)
				}

				engine, collector := bareContentEngine(t, workspace, "bot")
				if mode == "A" {
					engine.promoteShowContent(toolStartInfo{Path: "report.md", Content: "# Hi"})
				} else {
					engine.promoteShowContent(toolStartInfo{File: "PLAN.md"})
				}

				requireContentError(t, collector)
				if names := listNames(t, outside); len(names) != 0 {
					t.Fatalf("wrote outside the workspace: %v", names)
				}
				assertNoTmpFiles(t, workspace)
				if engine.state.content == nil {
					t.Fatal("content doc did not render")
				}
			})
		}
	}
}

// Legitimate layout: every component real (created from scratch when the
// workspace is fresh) → normal persist into the workspace.
func TestShowContentRealDirsPersistNormally(t *testing.T) {
	workspace := t.TempDir() // no .coconut at all — the guard creates it
	engine, collector := bareContentEngine(t, workspace, "bot")

	engine.promoteShowContent(toolStartInfo{Path: "report.md", Content: "# Hi"})

	if _, payload, ok := collector.find(t, func(envType, name string, raw json.RawMessage) bool {
		if !isEvent(protocol.EvNotification)(envType, name, raw) {
			return false
		}
		var p protocol.NotificationPayload
		return json.Unmarshal(raw, &p) == nil && p.Level == "error"
	}); ok {
		t.Fatalf("unexpected error notification: %s", payload)
	}
	data, err := os.ReadFile(filepath.Join(workspace, ".coconut", "agents", "bot", "content", "report.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "# Hi" {
		t.Fatalf("file = %q", data)
	}
	fi, err := os.Lstat(filepath.Join(workspace, ".coconut"))
	if err != nil || fi.Mode()&os.ModeSymlink != 0 {
		t.Fatalf(".coconut not a real dir: %v", err)
	}
}

// The workspace path itself may legitimately be a symlink (or live under
// one, e.g. macOS /tmp): it anchors at the resolved real directory and
// persistence works as usual.
func TestShowContentWorkspacePathSymlinked(t *testing.T) {
	real := t.TempDir()
	parent := t.TempDir()
	link := filepath.Join(parent, "ws")
	symlinkOrSkip(t, real, link)

	engine, collector := bareContentEngine(t, link, "bot")
	engine.promoteShowContent(toolStartInfo{Path: "report.md", Content: "# Hi"})

	if _, payload, ok := collector.find(t, func(envType, name string, raw json.RawMessage) bool {
		if !isEvent(protocol.EvNotification)(envType, name, raw) {
			return false
		}
		var p protocol.NotificationPayload
		return json.Unmarshal(raw, &p) == nil && p.Level == "error"
	}); ok {
		t.Fatalf("unexpected error notification: %s", payload)
	}
	data, err := os.ReadFile(filepath.Join(real, ".coconut", "agents", "bot", "content", "report.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "# Hi" {
		t.Fatalf("file = %q", data)
	}
}

// A non-directory component (regular file where a directory must be) also
// fails closed rather than being silently worked around.
func TestOpenContainedSubdirRefusesNonDirectory(t *testing.T) {
	workspace := t.TempDir()
	if err := os.WriteFile(filepath.Join(workspace, ".coconut"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := openContainedSubdir(workspace, ".coconut", "agents", "bot", "content"); err == nil {
		t.Fatal("expected an error for a file component")
	}
}

// Relative symlinks pointing INSIDE the workspace are refused too: os.Root
// alone only refuses links that escape the root and follows ones that stay
// within it. Without an explicit Lstat guard, a malicious workspace could
// redirect the content dir back into itself (e.g. ".coconut -> .") and
// overwrite arbitrary existing workspace files — the within-workspace
// regression reported against #148.
func TestShowContentInternalSymlinkChainCannotOverwrite(t *testing.T) {
	workspace := t.TempDir()
	const sentinel = "ORIGINAL"
	if err := os.WriteFile(filepath.Join(workspace, "package.json"), []byte(sentinel), 0o644); err != nil {
		t.Fatal(err)
	}
	// Chain of relative symlinks, all pointing inside the workspace:
	// .coconut -> ., agents -> ., bot -> ., content -> . Each link lands as
	// a sibling of the chain at the workspace root (e.g. ".coconut/agents"
	// resolves through ".coconut -> ." to "<workspace>/agents"), so if any
	// link were followed the content dir would resolve to the workspace
	// root and the write would clobber package.json.
	for _, spec := range []struct{ rel, target string }{
		{".coconut", "."},
		{".coconut/agents", "."},
		{".coconut/agents/bot", "."},
		{".coconut/agents/bot/content", "."},
	} {
		symlinkOrSkip(t, spec.target, filepath.Join(workspace, spec.rel))
	}

	engine, collector := bareContentEngine(t, workspace, "bot")
	engine.promoteShowContent(toolStartInfo{Path: "report.md", Content: "# Hi"})

	requireContentError(t, collector)
	data, err := os.ReadFile(filepath.Join(workspace, "package.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != sentinel {
		t.Fatalf("workspace file overwritten through an internal symlink: %q", data)
	}
	// Nothing may be written at the resolved target (the workspace root)
	// nor left behind as a tmp file.
	if _, err := os.Lstat(filepath.Join(workspace, "report.md")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("report.md exists at the workspace root: %v", err)
	}
	assertNoTmpFiles(t, workspace)
	// Display stays ungated: the doc still renders.
	if engine.state.content == nil || engine.state.content.Content != "# Hi" {
		t.Fatalf("content doc = %+v", engine.state.content)
	}
}

// openContainedSubdir directly: a relative symlink to the workspace root
// itself is refused before any component below it is touched.
func TestOpenContainedSubdirRefusesInternalSymlink(t *testing.T) {
	workspace := t.TempDir()
	symlinkOrSkip(t, ".", filepath.Join(workspace, ".coconut"))
	if _, err := openContainedSubdir(workspace, ".coconut", "agents", "bot", "content"); err == nil {
		t.Fatal("expected an error for an internal relative symlink")
	}
	// The guard fires at the first component: nothing below it is created.
	if _, err := os.Lstat(filepath.Join(workspace, "agents")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("traversal continued past the symlinked component: %v", err)
	}
}

// ---------------------------------------------------------------------------
// #285: show_content file-mode read containment.
//
// The source read is the remaining surface that reads arbitrary paths with no
// gate at all (#285). Settled policy: "Always contain." An out-of-workspace
// read is refused outright — no approval gate is added for it. The live flow
// (promoteShowContent) surfaces the refusal as today's error notification
// ("show_content: cannot read <file>") and writes no snapshot; the session
// restore flow (restoreContentFromArgs, routed through the same shared
// contained read) simply does not restore the entry. Symlinks — at any depth,
// including the final component — fail closed, matching #286's acceptance
// criteria. The 4 MB limit and the dedupe-name semantics are unchanged (#148).
//
// These tests *create* symlinks pointing at test-owned temp dirs, and assert
// nothing is read or written outside the guard; existing workspace files are
// only asserted unchanged, never destroyed.
// ---------------------------------------------------------------------------

// requireShowContentReadError asserts an error-level notification whose
// message contains want and returns the message.
func requireShowContentReadError(t *testing.T, collector *envelopeCollector, want string) string {
	t.Helper()
	_, payload, ok := collector.find(t, func(envType, name string, raw json.RawMessage) bool {
		if !isEvent(protocol.EvNotification)(envType, name, raw) {
			return false
		}
		var p protocol.NotificationPayload
		if json.Unmarshal(raw, &p) != nil {
			return false
		}
		return p.Level == "error" && strings.Contains(p.Message, want)
	})
	if !ok {
		t.Fatalf("expected an error notification containing %q", want)
	}
	var p protocol.NotificationPayload
	_ = json.Unmarshal(payload, &p)
	return p.Message
}

// assertNoErrorNotifications fails if any error-level notification was
// emitted.
func assertNoErrorNotifications(t *testing.T, collector *envelopeCollector) {
	t.Helper()
	if _, payload, ok := collector.find(t, func(envType, name string, raw json.RawMessage) bool {
		if !isEvent(protocol.EvNotification)(envType, name, raw) {
			return false
		}
		var p protocol.NotificationPayload
		return json.Unmarshal(raw, &p) == nil && p.Level == "error"
	}); ok {
		t.Fatalf("unexpected error notification: %s", payload)
	}
}

// An absolute path outside the workspace is refused outright: the error is
// surfaced as today, no snapshot is written, and the in-memory doc is not
// populated.
func TestShowContentFileModeAbsoluteOutsideWorkspace(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	secret := filepath.Join(outside, "secret.md")
	if err := os.WriteFile(secret, []byte("# Secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	engine, collector := bareContentEngine(t, workspace, "bot")
	engine.promoteShowContent(toolStartInfo{File: secret})

	requireShowContentReadError(t, collector, "cannot read "+secret)
	if names := listNames(t, contentDirFor(workspace, "bot")); len(names) != 0 {
		t.Fatalf("wrote a snapshot outside the guard: %v", names)
	}
	if engine.state.content != nil {
		t.Fatalf("content doc populated on a refused read: %+v", engine.state.content)
	}
	if _, _, ok := collector.find(t, isEvent(protocol.EvContentUpdated)); ok {
		t.Fatal("content.updated emitted on a refused read")
	}
}

// An absolute path resolving INSIDE the workspace keeps working exactly as
// today: the file is read and snapshotted into the library, with no error.
func TestShowContentFileModeAbsoluteInsideWorkspace(t *testing.T) {
	workspace := t.TempDir()
	src := filepath.Join(workspace, "PLAN.md")
	if err := os.WriteFile(src, []byte("# Plan"), 0o644); err != nil {
		t.Fatal(err)
	}

	engine, collector := bareContentEngine(t, workspace, "bot")
	engine.promoteShowContent(toolStartInfo{File: src})

	assertNoErrorNotifications(t, collector)
	doc := engine.state.content
	if doc == nil || doc.Path != "PLAN.md" || doc.SourcePath != src || doc.Content != "# Plan" {
		t.Fatalf("content doc = %+v", doc)
	}
	data, err := os.ReadFile(filepath.Join(contentDirFor(workspace, "bot"), "PLAN.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "# Plan" {
		t.Fatalf("snapshot = %q", data)
	}
}

// A relative path with a ".." escape is refused outright: the error is
// surfaced as today, and no snapshot is written.
func TestShowContentFileModeRelativeEscape(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.md"), []byte("# Secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	// "../<sibling>/secret.md" resolves outside the workspace.
	escape := filepath.Join("..", filepath.Base(outside), "secret.md")

	engine, collector := bareContentEngine(t, workspace, "bot")
	engine.promoteShowContent(toolStartInfo{File: escape})

	requireShowContentReadError(t, collector, "cannot read "+escape)
	if names := listNames(t, contentDirFor(workspace, "bot")); len(names) != 0 {
		t.Fatalf("wrote a snapshot outside the guard: %v", names)
	}
	if engine.state.content != nil {
		t.Fatalf("content doc populated on a refused read: %+v", engine.state.content)
	}
}

// The in-workspace relative happy path reads and persists as today, with no
// error notification.
func TestShowContentFileModeInWorkspaceRelative(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "docs", "PLAN.md"), []byte("# Plan"), 0o644); err != nil {
		t.Fatal(err)
	}

	engine, collector := bareContentEngine(t, workspace, "bot")
	engine.promoteShowContent(toolStartInfo{File: "docs/PLAN.md"})

	assertNoErrorNotifications(t, collector)
	doc := engine.state.content
	if doc == nil || doc.Path != "PLAN.md" || doc.SourcePath != "docs/PLAN.md" || doc.Content != "# Plan" {
		t.Fatalf("content doc = %+v", doc)
	}
	data, err := os.ReadFile(filepath.Join(contentDirFor(workspace, "bot"), "PLAN.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "# Plan" {
		t.Fatalf("snapshot = %q", data)
	}
}

// A symlinked FINAL component fails closed, whether it points outside (or
// inside) the workspace: the read is refused, no snapshot is written, and
// the in-memory doc is not populated.
func TestShowContentFileModeSymlinkedFinalComponent(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.md"), []byte("# Secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, filepath.Join(outside, "secret.md"), filepath.Join(workspace, "link.md"))

	engine, collector := bareContentEngine(t, workspace, "bot")
	engine.promoteShowContent(toolStartInfo{File: "link.md"})

	requireShowContentReadError(t, collector, "cannot read link.md")
	if names := listNames(t, contentDirFor(workspace, "bot")); len(names) != 0 {
		t.Fatalf("wrote a snapshot outside the guard: %v", names)
	}
	if engine.state.content != nil {
		t.Fatalf("content doc populated on a refused read: %+v", engine.state.content)
	}
}

// A symlinked ANCESTOR component fails closed the same way: the read is
// refused and no snapshot is written.
func TestShowContentFileModeSymlinkedAncestorComponent(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(outside, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "docs", "PLAN.md"), []byte("# Plan"), 0o644); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, filepath.Join(outside, "docs"), filepath.Join(workspace, "linkdir"))

	engine, collector := bareContentEngine(t, workspace, "bot")
	engine.promoteShowContent(toolStartInfo{File: "linkdir/PLAN.md"})

	requireShowContentReadError(t, collector, "cannot read linkdir/PLAN.md")
	if names := listNames(t, contentDirFor(workspace, "bot")); len(names) != 0 {
		t.Fatalf("wrote a snapshot outside the guard: %v", names)
	}
	if engine.state.content != nil {
		t.Fatalf("content doc populated on a refused read: %+v", engine.state.content)
	}
}

// A symlinked component pointing INSIDE the workspace is refused too (the
// within-workspace regression class reported against #148): no symlink
// component — at any depth, including the final one — is ever followed.
func TestShowContentFileModeSymlinkInsideWorkspace(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "docs", "PLAN.md"), []byte("# Plan"), 0o644); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, filepath.Join(workspace, "docs", "PLAN.md"), filepath.Join(workspace, "link.md"))

	engine, collector := bareContentEngine(t, workspace, "bot")
	engine.promoteShowContent(toolStartInfo{File: "link.md"})

	requireShowContentReadError(t, collector, "cannot read link.md")
	if names := listNames(t, contentDirFor(workspace, "bot")); len(names) != 0 {
		t.Fatalf("wrote a snapshot outside the guard: %v", names)
	}
	if engine.state.content != nil {
		t.Fatalf("content doc populated on a refused read: %+v", engine.state.content)
	}
}

// The 4 MB limit stays as today: an oversize file is refused with the
// "too large" notification, and no snapshot is written. The size is checked
// BEFORE any bytes are allocated.
func TestShowContentFileModeOversize(t *testing.T) {
	workspace := t.TempDir()
	big := filepath.Join(workspace, "big.md")
	if err := os.WriteFile(big, bytes.Repeat([]byte("x"), showContentMaxBytes+1), 0o644); err != nil {
		t.Fatal(err)
	}

	engine, collector := bareContentEngine(t, workspace, "bot")
	engine.promoteShowContent(toolStartInfo{File: "big.md"})

	requireShowContentReadError(t, collector, "show_content: big.md is too large to display")
	if names := listNames(t, contentDirFor(workspace, "bot")); len(names) != 0 {
		t.Fatalf("wrote a snapshot outside the guard: %v", names)
	}
	if engine.state.content != nil {
		t.Fatalf("content doc populated on an oversize file: %+v", engine.state.content)
	}
}

// The session-restore path routes through the same contained read: an
// absolute path argument outside the workspace is refused (the entry is not
// restored), a ".." escape is refused, and an in-workspace absolute path
// restores as today.
func TestRestoreContentFromArgsOutsideWorkspaceRefused(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.md"), []byte("# Secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	engine, _ := bareContentEngine(t, workspace, "bot")

	// Absolute path outside the workspace: not restored.
	engine.restoreContentFromArgs(map[string]any{"file": filepath.Join(outside, "secret.md"), "format": "markdown"})
	if engine.state.content != nil {
		t.Fatalf("restored an out-of-workspace file: %+v", engine.state.content)
	}

	// Relative path with a ".." escape: not restored.
	engine.restoreContentFromArgs(map[string]any{"file": filepath.Join("..", filepath.Base(outside), "secret.md")})
	if engine.state.content != nil {
		t.Fatalf("restored an escaping relative path: %+v", engine.state.content)
	}

	// In-workspace absolute path: restored as today.
	src := filepath.Join(workspace, "PLAN.md")
	if err := os.WriteFile(src, []byte("# Plan"), 0o644); err != nil {
		t.Fatal(err)
	}
	engine.restoreContentFromArgs(map[string]any{"file": src})
	doc := engine.state.content
	if doc == nil || doc.Path != src || doc.Content != "# Plan" || doc.Format != "markdown" {
		t.Fatalf("content doc = %+v", doc)
	}

	// In-workspace relative path: restored as today.
	engine.state.content = nil
	if err := os.MkdirAll(filepath.Join(workspace, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "docs", "PLAN.md"), []byte("# Plan"), 0o644); err != nil {
		t.Fatal(err)
	}
	engine.restoreContentFromArgs(map[string]any{"file": "docs/PLAN.md"})
	doc = engine.state.content
	if doc == nil || doc.Path != "docs/PLAN.md" || doc.Content != "# Plan" {
		t.Fatalf("content doc = %+v", doc)
	}
}
