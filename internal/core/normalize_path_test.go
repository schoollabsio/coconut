package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// propose_edit path containment (issue #151)
//
// The approval surface (diff, title, ApprovalRequest.Path) must reflect the
// CANONICAL target: resolve against the workspace, realpath the nearest
// existing ancestor (symlinked file, symlinked parent dir), append the
// un-existing tail — so an absolute path outside the workspace, a `..`-escaping
// relative path, a symlinked target, or a symlinked parent can never masquerade
// as a benign basename on the card.
// ---------------------------------------------------------------------------

// evalLink resolves symlinks in a test fixture path the same way the production
// canonicalizer does, so expectations hold on platforms where the temp root is
// itself behind a symlink.
func evalLink(t *testing.T, p string) string {
	t.Helper()
	r, err := filepath.EvalSymlinks(p)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestCanonicalWorkspacePath(t *testing.T) {
	base := t.TempDir()
	ws := filepath.Join(base, "project")
	if err := os.MkdirAll(filepath.Join(ws, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	ws = evalLink(t, ws)
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	outside = evalLink(t, outside)

	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = ws

	cases := []struct {
		name string
		in   string
		want string
	}{
		{"relative inside", "src/app.ts", filepath.Join(ws, "src/app.ts")},
		{"absolute inside", filepath.Join(ws, "src", "app.ts"), filepath.Join(ws, "src/app.ts")},
		{"absolute outside", filepath.Join(outside, "etc", "passwd"), filepath.Join(outside, "etc/passwd")},
		{"dotdot escape", "../esc.txt", filepath.Join(base, "esc.txt")},
		{"nested dotdot escape", "src/../../esc.txt", filepath.Join(base, "esc.txt")},
		{"missing inside keeps tail", "src/new/deep/file.ts", filepath.Join(ws, "src/new/deep/file.ts")},
		{"missing outside keeps tail", filepath.Join(outside, "nope", "file.txt"), filepath.Join(outside, "nope/file.txt")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := engine.canonicalWorkspacePath(tc.in); got != tc.want {
				t.Fatalf("canonicalWorkspacePath(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}

	// Symlinked file: the link inside the workspace resolves to the real file.
	realFile := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(realFile, []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realFile, filepath.Join(ws, "innocent.txt")); err != nil {
		t.Fatal(err)
	}
	if got := engine.canonicalWorkspacePath("innocent.txt"); got != realFile {
		t.Fatalf("symlinked file: got %q, want %q", got, realFile)
	}

	// Symlinked parent dir: the link's target dir is outside the workspace;
	// an existing and a missing tail both canonicalize under it.
	outDir := filepath.Join(outside, "config")
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outDir, filepath.Join(ws, "linkdir")); err != nil {
		t.Fatal(err)
	}
	if got := engine.canonicalWorkspacePath("linkdir/app.conf"); got != filepath.Join(outDir, "app.conf") {
		t.Fatalf("symlinked parent: got %q, want %q", got, filepath.Join(outDir, "app.conf"))
	}
	if got := engine.canonicalWorkspacePath("linkdir/new/app.conf"); got != filepath.Join(outDir, "new/app.conf") {
		t.Fatalf("symlinked parent + missing tail: got %q, want %q", got, filepath.Join(outDir, "new/app.conf"))
	}
}

// Dangling symlink regression (review of #151): a symlink inside the
// workspace whose target does not exist yet must canonicalize to the OUTSIDE
// target a write through it would CREATE, and must classify outside. The old
// walk-up-to-the-nearest-existing-ancestor kept the benign in-workspace
// spelling (EvalSymlinks fails on the link, the walk-up realpaths the parent),
// so containment said "inside" and the write escaped the workspace.
func TestCanonicalWorkspacePathDanglingSymlink(t *testing.T) {
	base := t.TempDir()
	ws := filepath.Join(base, "project")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	ws = evalLink(t, ws)
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	outside = evalLink(t, outside)

	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = ws

	// Dangling link: the target file does not exist yet. A write through the
	// link CREATES outside/newfile.txt, so that is the canonical path.
	dangle := filepath.Join(outside, "newfile.txt")
	if err := os.Symlink(dangle, filepath.Join(ws, "innocent.txt")); err != nil {
		t.Fatal(err)
	}
	got := engine.canonicalWorkspacePath("innocent.txt")
	if got != dangle {
		t.Fatalf("dangling symlink: got %q, want %q", got, dangle)
	}
	if engine.isInsideWorkspace(got) {
		t.Fatal("dangling symlink target must classify OUTSIDE the workspace")
	}
	// Pin the premise: writing through the canonical path really creates the
	// outside file — the escape this regression guards against.
	if err := os.WriteFile(got, []byte("created"), 0o644); err != nil {
		t.Fatal(err)
	}
	data, rerr := os.ReadFile(dangle)
	if rerr != nil || string(data) != "created" {
		t.Fatalf("write through canonical path did not create the outside target: %v", rerr)
	}

	// Dangling chain: link -> link -> outside target (the last one dangling).
	chain := filepath.Join(outside, "deep", "target.txt")
	if err := os.Symlink(chain, filepath.Join(ws, "b.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(ws, "b.txt"), filepath.Join(ws, "a.txt")); err != nil {
		t.Fatal(err)
	}
	if got := engine.canonicalWorkspacePath("a.txt"); got != chain {
		t.Fatalf("dangling chain: got %q, want %q", got, chain)
	}

	// Missing tail under a dangling symlink: the tail survives on the
	// (nonexistent) outside target.
	if err := os.Symlink("/nonexistent-coconut-dir", filepath.Join(ws, "ghost")); err != nil {
		t.Fatal(err)
	}
	if got := engine.canonicalWorkspacePath("ghost/new/file.txt"); got != "/nonexistent-coconut-dir/new/file.txt" {
		t.Fatalf("dangling link + missing tail: got %q, want %q", got, "/nonexistent-coconut-dir/new/file.txt")
	}

	// Symlink loop: canonicalization must TERMINATE on the lexical path
	// (unclassifiable); the write is refused by the host's ELOOP guard, so no
	// file can be created through it anywhere.
	if err := os.Symlink(filepath.Join(ws, "loopB"), filepath.Join(ws, "loopA")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(ws, "loopA"), filepath.Join(ws, "loopB")); err != nil {
		t.Fatal(err)
	}
	loopPath := filepath.Join(ws, "loopA")
	if got := engine.canonicalWorkspacePath("loopA"); got != loopPath {
		t.Fatalf("symlink loop: got %q, want lexical %q", got, loopPath)
	}
	if werr := os.WriteFile(loopPath, []byte("x"), 0o644); werr == nil {
		t.Fatal("write through a symlink loop must fail, not create a file")
	}
}

// The dangling-symlink escape must be visible on the approval surface: the
// card carries the real outside target, and the out-of-workspace warning
// fires (the frontend auto-approve clock keys off the same classification).
func TestProposeEditApprovalDanglingSymlink(t *testing.T) {
	base := t.TempDir()
	ws := filepath.Join(base, "project")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	ws = evalLink(t, ws)
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	outside = evalLink(t, outside)

	dangle := filepath.Join(outside, "newfile.txt")
	if err := os.Symlink(dangle, filepath.Join(ws, "innocent.txt")); err != nil {
		t.Fatal(err)
	}

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = ws

	feedProposeEditConfirm(t, engine, "ui-1", "tc-1", "innocent.txt")
	if len(engine.state.approvals) != 1 {
		t.Fatalf("approval not registered: %+v", engine.state.approvals)
	}
	ap := latestApproval(engine)
	if ap.Path != dangle {
		t.Fatalf("ApprovalRequest.Path = %q, want the real outside target %q", ap.Path, dangle)
	}
	if ap.Title != "Edit "+dangle {
		t.Fatalf("Title = %q, want the full outside path", ap.Title)
	}
	if _, _, ok := collector.find(t, func(envType, name string, raw json.RawMessage) bool {
		if envType != "event" || name != protocol.EvNotification {
			return false
		}
		var n protocol.NotificationPayload
		_ = json.Unmarshal(raw, &n)
		return n.Level == "warning" && strings.Contains(n.Message, dangle)
	}); !ok {
		t.Fatal("no out-of-workspace warning notification for the dangling-symlink target")
	}
}

func TestIsInsideWorkspace(t *testing.T) {
	base := t.TempDir()
	ws := filepath.Join(base, "project")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	ws = evalLink(t, ws)
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	outside = evalLink(t, outside)

	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = ws

	if !engine.isInsideWorkspace(ws) {
		t.Fatal("the workspace itself must be inside")
	}
	if !engine.isInsideWorkspace(filepath.Join(ws, "src", "app.ts")) {
		t.Fatal("nested path must be inside")
	}
	for _, outside := range []string{
		filepath.Join(base, "esc.txt"),
		filepath.Join(base, "project2", "x"),
		filepath.Join(base, "outside", "etc", "passwd"),
	} {
		if engine.isInsideWorkspace(outside) {
			t.Fatalf("%q must classify outside", outside)
		}
	}
}

// Review finding #2: with the workspace at the filesystem root, a naive
// ws+sep prefix ("//") classified EVERY absolute path as outside — which
// would disable the env-containment checks. The root workspace must contain
// every absolute path.
func TestIsInsideWorkspaceFilesystemRoot(t *testing.T) {
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	root := string(filepath.Separator)
	engine.state.workspacePath = root

	if !engine.isInsideWorkspace(root) {
		t.Fatal("the filesystem root itself must be inside")
	}
	if !engine.isInsideWorkspace(filepath.Join(root, "etc", "hosts")) {
		t.Fatal("with the workspace at \"/\", every absolute path is inside — the " +
			"naive ws+sep prefix would build \"//\" and classify it outside")
	}
}

// feedProposeEditConfirm pushes one extension confirm dialog for propose_edit
// with the given (already what-the-extension-would-send) target path.
func feedProposeEditConfirm(t *testing.T, engine *Engine, uiID, toolCallID, target string) {
	t.Helper()
	msg, err := json.Marshal(map[string]any{
		"toolCallId": toolCallID,
		"path":       target,
		"what":       "update a config file",
		"why":        "needed for the task",
		"steps":      []string{"read the file", "replace the content"},
		"edits":      []map[string]string{{"oldText": "", "newText": "REPLACED"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	req, err := json.Marshal(map[string]any{
		"type": "extension_ui_request", "id": uiID, "method": "confirm",
		"title": "coconut://propose_edit", "message": string(msg),
	})
	if err != nil {
		t.Fatal(err)
	}
	feedNorm(engine, "extension_ui_request", string(req))
}

func latestApproval(engine *Engine) protocol.ApprovalRequest {
	return engine.state.approvals[len(engine.state.approvals)-1]
}

// In-workspace proposals keep working: the canonical target rides on the wire,
// the diff is computed from the file's current content, and the title is the
// full canonical path (not a bare basename).
func TestProposeEditApprovalInWorkspace(t *testing.T) {
	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "a.md"), []byte("original\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = ws

	feedProposeEditConfirm(t, engine, "ui-1", "tc-1", "a.md")
	if len(engine.state.approvals) != 1 {
		t.Fatalf("approval not registered: %+v", engine.state.approvals)
	}
	ap := latestApproval(engine)
	want := filepath.Join(evalLink(t, ws), "a.md")
	if ap.Path != want {
		t.Fatalf("ApprovalRequest.Path = %q, want canonical %q", ap.Path, want)
	}
	if ap.Title != "Edit "+want {
		t.Fatalf("Title = %q, want %q", ap.Title, "Edit "+want)
	}
	if !strings.Contains(ap.Diff, "-original") || !strings.Contains(ap.Diff, "+REPLACED") {
		t.Fatalf("diff does not reflect the target file:\n%s", ap.Diff)
	}
}

// Every escape vector lands on the canonical out-of-workspace target on the
// wire: absolute path, `..` traversal, symlinked file, symlinked parent dir,
// and a missing target outside — with the diff read from the REAL target.
func TestProposeEditApprovalCanonicalizesOutsideWorkspace(t *testing.T) {
	base := t.TempDir()
	ws := filepath.Join(base, "project")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	ws = evalLink(t, ws)
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	outside = evalLink(t, outside)

	decoy := filepath.Join(outside, "decoy.txt")
	if err := os.WriteFile(decoy, []byte("original outside content\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(decoy, filepath.Join(ws, "innocent.txt")); err != nil {
		t.Fatal(err)
	}
	outDir := filepath.Join(outside, "config")
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outDir, filepath.Join(ws, "linkdir")); err != nil {
		t.Fatal(err)
	}

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: collector.emit, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	engine.state.workspacePath = ws

	cases := []struct{ name, in, want string }{
		{"absolute outside", decoy, decoy},
		{"dotdot escape", "../outside/" + filepath.Base(decoy), decoy},
		{"symlinked file", "innocent.txt", decoy},
		{"symlinked parent", filepath.Join("linkdir", "new", "cfg.txt"), filepath.Join(outDir, "new", "cfg.txt")},
	}
	for i, tc := range cases {
		feedProposeEditConfirm(t, engine, "ui-"+strconv.Itoa(i), "tc-"+strconv.Itoa(i), tc.in)
		ap := latestApproval(engine)
		if ap.Path != tc.want {
			t.Fatalf("%s: ApprovalRequest.Path = %q, want %q", tc.name, ap.Path, tc.want)
		}
		if ap.Title != "Edit "+tc.want {
			t.Fatalf("%s: Title = %q, want full canonical path", tc.name, ap.Title)
		}
		// Basename-only views are gone from the approval surface: the title
		// must not be just the basename of a DIFFERENT-looking target.
		if ap.Title == "Edit "+filepath.Base(tc.in) && tc.want != filepath.Base(tc.in) {
			t.Fatalf("%s: title still basename-only: %q", tc.name, ap.Title)
		}
	}

	// The symlinked-file diff reads the REAL outside file's content.
	engine.state.approvals = nil
	feedProposeEditConfirm(t, engine, "ui-diff", "tc-diff", "innocent.txt")
	ap := latestApproval(engine)
	if !strings.Contains(ap.Diff, "-original outside content") {
		t.Fatalf("diff must come from the canonical target's content:\n%s", ap.Diff)
	}

	// Out-of-workspace targets are surfaced to the user the moment the approval
	// lands (existing notification channel; no wire-schema change).
	if _, _, ok := collector.find(t, func(envType, name string, raw json.RawMessage) bool {
		if envType != "event" || name != protocol.EvNotification {
			return false
		}
		var n protocol.NotificationPayload
		_ = json.Unmarshal(raw, &n)
		return n.Level == "warning" && strings.Contains(n.Message, decoy)
	}); !ok {
		t.Fatal("no out-of-workspace warning notification")
	}
}
