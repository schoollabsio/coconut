package core

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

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
// #286: content library read containment.
//
// The write paths above go through the verified content-dir descriptor, but a
// symlinked layout used to be readable too: the library scan listed the
// symlink target's files and a load read them. Both read paths now open the
// library through the same Lstat-walk verification, non-creating, and decide on
// each entry's OWN type — so an external link, an internal link, and an
// entry-level link are all excluded from the listing and from the load.
//
// These tests create symlinks pointing at test-owned temp dirs and at other
// paths inside the workspace, and assert that nothing outside the library is
// listed or read; existing files are only asserted unchanged, never destroyed.
// ---------------------------------------------------------------------------

// listedLibraryNames returns the names a scan reports, newest first.
func listedLibraryNames(t *testing.T, engine *Engine) []string {
	t.Helper()
	var out []string
	for _, e := range engine.scanContentLibraryLocked() {
		out = append(out, e.Name)
	}
	return out
}

// A symlinked final component is refused on the read side exactly as on the
// write side: the link target's files are neither listed nor loadable, and the
// target is never read.
func TestContentReadRefusesSymlinkedContentDir(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	// The full real chain down to the parent of the symlinked component.
	if err := os.MkdirAll(filepath.Join(workspace, ".coconut", "agents", "bot"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "id_rsa"), []byte("SECRET"), 0o600); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, outside, filepath.Join(workspace, ".coconut", "agents", "bot", "content"))

	engine, _ := bareContentEngine(t, workspace, "bot")
	if names := listedLibraryNames(t, engine); len(names) != 0 {
		t.Fatalf("listed entries outside the workspace: %v", names)
	}
	engine.rescanContentLibraryLocked()
	if len(engine.state.contentLibrary) != 0 {
		t.Fatalf("library = %+v", engine.state.contentLibrary)
	}
	if engine.loadContentEntryLocked("id_rsa") {
		t.Fatal("a load through the symlinked content dir must fail closed")
	}
	if engine.state.content != nil {
		t.Fatalf("content doc = %+v", engine.state.content)
	}
}

// A symlinked ancestor component fails closed the same way. The link target
// holds the full <slug>/content/<name> shape, so the unfixed code would have
// listed and read the target's file.
func TestContentReadRefusesSymlinkedAncestorComponents(t *testing.T) {
	cases := []struct {
		name   string
		rel    string // component path under the workspace to replace with a symlink
		tail   string // path under the link target that must hold the entry
		linked string // the name the unfixed read path would have found
	}{
		{".coconut", ".coconut", "agents/bot/content/leak.md", "leak.md"},
		{".coconut/agents", filepath.Join(".coconut", "agents"), "bot/content/leak.md", "leak.md"},
		{".coconut/agents/<slug>", filepath.Join(".coconut", "agents", "bot"), "content/leak.md", "leak.md"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			outside := t.TempDir()
			if err := os.MkdirAll(filepath.Join(outside, filepath.Dir(tc.tail)), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(outside, tc.tail), []byte("SECRET"), 0o600); err != nil {
				t.Fatal(err)
			}
			workspace := t.TempDir()
			parent := filepath.Join(workspace, filepath.Dir(tc.rel))
			if err := os.MkdirAll(parent, 0o755); err != nil {
				t.Fatal(err)
			}
			symlinkOrSkip(t, outside, filepath.Join(workspace, tc.rel))

			engine, _ := bareContentEngine(t, workspace, "bot")
			if names := listedLibraryNames(t, engine); len(names) != 0 {
				t.Fatalf("listed entries outside the workspace: %v", names)
			}
			if engine.loadContentEntryLocked(tc.linked) {
				t.Fatal("a load through the symlinked ancestor must fail closed")
			}
			if engine.state.content != nil {
				t.Fatalf("content doc = %+v", engine.state.content)
			}
		})
	}
}

// A relative symlink chain pointing back INSIDE the workspace is refused too:
// the library reports no entries, and a file the links resolve to is not
// loadable — mirroring the write-side internal-symlink test above.
func TestContentReadRefusesInternalSymlinkChain(t *testing.T) {
	workspace := t.TempDir()
	const sentinel = "ORIGINAL"
	if err := os.WriteFile(filepath.Join(workspace, "package.json"), []byte(sentinel), 0o600); err != nil {
		t.Fatal(err)
	}
	// Every component is a relative link to "." , so the library path resolves
	// to the workspace root — where the sentinel file sits. A read that followed
	// the links would list and read it.
	for _, spec := range []struct{ rel, target string }{
		{".coconut", "."},
		{".coconut/agents", "."},
		{".coconut/agents/bot", "."},
		{".coconut/agents/bot/content", "."},
	} {
		symlinkOrSkip(t, spec.target, filepath.Join(workspace, spec.rel))
	}

	engine, _ := bareContentEngine(t, workspace, "bot")
	if names := listedLibraryNames(t, engine); len(names) != 0 {
		t.Fatalf("listed entries through the internal symlink chain: %v", names)
	}
	if engine.loadContentEntryLocked("package.json") {
		t.Fatal("an internal symlink must not redirect the read into the workspace")
	}
	data, err := os.ReadFile(filepath.Join(workspace, "package.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != sentinel {
		t.Fatalf("workspace file changed through an internal symlink: %q", data)
	}
}

// A symlinked ENTRY is the fourth exposure: every directory component is real,
// so the library opens fine and the link sits inside it. The link is excluded
// from the listing and is not loadable, whether it points outside the library
// dir or to a sibling inside it.
func TestContentReadRefusesSymlinkedEntry(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.md"), []byte("SECRET"), 0o600); err != nil {
		t.Fatal(err)
	}
	dir := contentDirFor(workspace, "bot")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "sibling.md"), []byte("# Sibling"), 0o600); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, filepath.Join(outside, "secret.md"), filepath.Join(dir, "to-outside.md"))
	symlinkOrSkip(t, "sibling.md", filepath.Join(dir, "to-sibling.md"))

	engine, _ := bareContentEngine(t, workspace, "bot")
	names := listedLibraryNames(t, engine)
	if len(names) != 1 || names[0] != "sibling.md" {
		t.Fatalf("listing = %v, want only the real file", names)
	}
	if engine.loadContentEntryLocked("to-outside.md") {
		t.Fatal("an entry pointing outside the library must not be loadable")
	}
	if engine.loadContentEntryLocked("to-sibling.md") {
		t.Fatal("an entry pointing at a sibling inside the library must not be loadable")
	}
	// The listing and the load agree: every listed name is loadable.
	if !engine.loadContentEntryLocked("sibling.md") {
		t.Fatal("listed entry is not loadable")
	}
	if engine.state.content == nil || engine.state.content.Path != "sibling.md" {
		t.Fatalf("content doc = %+v", engine.state.content)
	}
}

// A read never creates the library: a workspace with no content dir reports an
// empty library, and the directory is still absent afterwards.
func TestContentReadDoesNotCreateTheLibraryDir(t *testing.T) {
	workspace := t.TempDir()
	engine, _ := bareContentEngine(t, workspace, "bot")

	if entries := engine.scanContentLibraryLocked(); entries != nil {
		t.Fatalf("library = %+v, want nil", entries)
	}
	engine.rescanContentLibraryLocked()
	if engine.state.contentLibrary != nil {
		t.Fatalf("library = %+v, want nil", engine.state.contentLibrary)
	}
	if engine.loadContentEntryLocked("report.md") {
		t.Fatal("a missing library must not be loadable")
	}
	if _, err := os.Lstat(filepath.Join(workspace, ".coconut")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("a passive read created (or found) .coconut: %v", err)
	}
}

// Legitimate layout (every component a real directory): the scan lists the
// entries and the load reads them. A missing entry and an oversize entry fail
// closed, and the size cap is enforced on the entry's reported size before any
// bytes are read.
func TestContentReadOnRealDir(t *testing.T) {
	workspace := t.TempDir()
	dir := contentDirFor(workspace, "bot")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "report.md"), []byte("# Report"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A sparse file over the cap: the size test rejects it before it is read.
	oversize := filepath.Join(dir, "big.md")
	f, err := os.OpenFile(oversize, os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(showContentMaxBytes + 1); err != nil {
		f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-time.Hour)
	if err := os.Chtimes(oversize, past, past); err != nil {
		t.Fatal(err)
	}

	engine, _ := bareContentEngine(t, workspace, "bot")
	names := listedLibraryNames(t, engine)
	if len(names) != 2 || names[0] != "report.md" || names[1] != "big.md" {
		t.Fatalf("listing = %v, want the real files only", names)
	}
	if engine.loadContentEntryLocked("missing.md") {
		t.Fatal("a missing entry must not be loadable")
	}
	if engine.loadContentEntryLocked("big.md") {
		t.Fatal("an oversize entry must not be loadable")
	}
	if !engine.loadContentEntryLocked("report.md") {
		t.Fatal("a real entry must be loadable")
	}
	doc := engine.state.content
	if doc == nil || doc.Path != "report.md" || doc.Content != "# Report" || doc.Format != "markdown" {
		t.Fatalf("content doc = %+v", doc)
	}
}
