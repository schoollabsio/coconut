package core

// Workspace containment for propose_edit targets (issue #151): the backend
// canonicalizes the target before it reads, diffs, or titles it, so the
// approval surface (diff, Title, ApprovalRequest.Path) always speaks about
// the REAL target — an absolute, `..`-escaping, or symlinked path can no
// longer present a benign basename-only view of an out-of-workspace file.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

// wsSandbox builds a workspace plus a sibling directory outside it, both
// rooted at a realpath-ed temp dir (symlinked temp roots never skew
// expectations). Returns the workspace, the outside dir, and the real
// workspace root.
func wsSandbox(t *testing.T) (workspace, outside string) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	workspace = filepath.Join(root, "ws")
	outside = filepath.Join(root, "outside")
	if err := os.MkdirAll(filepath.Join(workspace, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "file.txt"), []byte("in workspace\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("outside secret\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return workspace, outside
}

func TestCanonicalizePath(t *testing.T) {
	t.Run("relative in-workspace", func(t *testing.T) {
		ws, _ := wsSandbox(t)
		e := engineFor(t, ws)
		if got := e.canonicalizePath("file.txt"); got != filepath.Join(ws, "file.txt") {
			t.Fatalf("got %q", got)
		}
	})
	t.Run("relative with dot-segments", func(t *testing.T) {
		ws, _ := wsSandbox(t)
		e := engineFor(t, ws)
		if got := e.canonicalizePath("sub/../file.txt"); got != filepath.Join(ws, "file.txt") {
			t.Fatalf("got %q", got)
		}
	})
	t.Run("absolute in-workspace", func(t *testing.T) {
		ws, _ := wsSandbox(t)
		e := engineFor(t, ws)
		got := e.canonicalizePath(filepath.Join(ws, "sub", "..", "file.txt"))
		if got != filepath.Join(ws, "file.txt") {
			t.Fatalf("got %q", got)
		}
	})
	t.Run("absolute outside stays outside", func(t *testing.T) {
		ws, outside := wsSandbox(t)
		e := engineFor(t, ws)
		got := e.canonicalizePath(filepath.Join(outside, "secret.txt"))
		if got != filepath.Join(outside, "secret.txt") {
			t.Fatalf("got %q", got)
		}
	})
	t.Run("dot-dot escape lands outside", func(t *testing.T) {
		ws, outside := wsSandbox(t)
		e := engineFor(t, ws)
		if got := e.canonicalizePath("../outside/secret.txt"); got != filepath.Join(outside, "secret.txt") {
			t.Fatalf("got %q", got)
		}
		if got := e.canonicalizePath("sub/../../outside/secret.txt"); got != filepath.Join(outside, "secret.txt") {
			t.Fatalf("got %q", got)
		}
	})
	t.Run("symlinked file resolves to its real target", func(t *testing.T) {
		ws, outside := wsSandbox(t)
		e := engineFor(t, ws)
		if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(ws, "linked.txt")); err != nil {
			t.Fatal(err)
		}
		if got := e.canonicalizePath("linked.txt"); got != filepath.Join(outside, "secret.txt") {
			t.Fatalf("got %q", got)
		}
	})
	t.Run("symlinked parent directory resolves to its real target", func(t *testing.T) {
		ws, outside := wsSandbox(t)
		e := engineFor(t, ws)
		if err := os.Symlink(outside, filepath.Join(ws, "linkdir")); err != nil {
			t.Fatal(err)
		}
		if got := e.canonicalizePath("linkdir/secret.txt"); got != filepath.Join(outside, "secret.txt") {
			t.Fatalf("got %q", got)
		}
		// Non-existent target under a symlinked parent keeps its tail.
		if got := e.canonicalizePath("linkdir/created/now.txt"); got != filepath.Join(outside, "created", "now.txt") {
			t.Fatalf("got %q", got)
		}
	})
	t.Run("non-existent targets inside and outside keep their tails", func(t *testing.T) {
		ws, outside := wsSandbox(t)
		e := engineFor(t, ws)
		if got := e.canonicalizePath("new/deep/file.txt"); got != filepath.Join(ws, "new", "deep", "file.txt") {
			t.Fatalf("got %q", got)
		}
		if got := e.canonicalizePath("../outside/new/file.txt"); got != filepath.Join(outside, "new", "file.txt") {
			t.Fatalf("got %q", got)
		}
	})
	t.Run("workspace root canonicalizes to itself", func(t *testing.T) {
		ws, _ := wsSandbox(t)
		e := engineFor(t, ws)
		if got := e.canonicalizePath("."); got != ws {
			t.Fatalf("got %q", got)
		}
	})
}

func TestWithinWorkspace(t *testing.T) {
	const ws = "/work/ws"
	if !withinWorkspace(ws, ws) {
		t.Fatal("the workspace root must be contained")
	}
	if !withinWorkspace(ws, "/work/ws/file.txt") || !withinWorkspace(ws, "/work/ws/sub/deep/f") {
		t.Fatal("in-workspace targets must be contained")
	}
	for _, outside := range []string{"/work", "/workshop/ws", "/work/ws-other", "/etc/passwd"} {
		if withinWorkspace(ws, outside) {
			t.Fatalf("%q must NOT be contained in %q", outside, ws)
		}
	}
}

// engineFor builds a minimal engine pinned to a workspace.
func engineFor(t *testing.T, workspace string) *Engine {
	t.Helper()
	e, err := NewEngine(EngineConfig{ConfigDir: t.TempDir(), Emit: func(any) {}})
	if err != nil {
		t.Fatal(err)
	}
	e.state.workspacePath = workspace
	return e
}

// proposeEditRequest builds the extension_ui_request envelope pi writes for a
// gated propose_edit.
func proposeEditRequest(id, toolCallID, path string) string {
	msg, err := json.Marshal(map[string]any{
		"toolCallId": toolCallID,
		"path":       path,
		"what":       "update a config file",
		"why":        "looks harmless",
		"edits":      []map[string]any{{"oldText": "", "newText": "REPLACED"}},
	})
	if err != nil {
		panic(err)
	}
	env, err := json.Marshal(map[string]any{
		"type":    "extension_ui_request",
		"id":      id,
		"method":  "confirm",
		"title":   "coconut://propose_edit",
		"message": string(msg),
	})
	if err != nil {
		panic(err)
	}
	return string(env)
}

// The approval surface must reflect the canonical target for an IN-workspace
// proposal: full absolute Path (not the raw relative), full-path Title, and a
// diff computed from the real file.
func TestBridgeProposeEditInWorkspaceIsCanonical(t *testing.T) {
	ws, _ := wsSandbox(t)
	engine := engineFor(t, ws)

	feedNorm(engine, "extension_ui_request", proposeEditRequest("ui-1", "tc-1", "file.txt"))
	if len(engine.state.approvals) != 1 {
		t.Fatalf("approval not registered: %+v", engine.state.approvals)
	}
	appr := engine.state.approvals[0]
	want := filepath.Join(ws, "file.txt")
	if appr.Path != want {
		t.Fatalf("Path = %q, want canonical %q", appr.Path, want)
	}
	if !strings.Contains(appr.Title, want) {
		t.Fatalf("Title = %q, want it to carry the full canonical path %q", appr.Title, want)
	}
	if !strings.Contains(appr.Diff, "-in workspace") || !strings.Contains(appr.Diff, "+REPLACED") {
		t.Fatalf("diff must come from the real in-workspace file:\n%s", appr.Diff)
	}
}

// An ABSOLUTE out-of-workspace proposal: Path/Title/diff all reflect the
// canonical outside target — never a basename-only view.
func TestBridgeProposeEditAbsoluteOutsideIsCanonical(t *testing.T) {
	ws, outside := wsSandbox(t)
	engine := engineFor(t, ws)

	feedNorm(engine, "extension_ui_request", proposeEditRequest("ui-1", "tc-1", filepath.Join(outside, "secret.txt")))
	if len(engine.state.approvals) != 1 {
		t.Fatalf("approval not registered: %+v", engine.state.approvals)
	}
	appr := engine.state.approvals[0]
	want := filepath.Join(outside, "secret.txt")
	if appr.Path != want {
		t.Fatalf("Path = %q, want canonical %q", appr.Path, want)
	}
	if !strings.Contains(appr.Title, want) {
		t.Fatalf("Title = %q, want it to carry the full canonical path %q", appr.Title, want)
	}
	if !strings.Contains(appr.Diff, "-outside secret") {
		t.Fatalf("diff must come from the real outside file:\n%s", appr.Diff)
	}
	if withinWorkspace(ws, appr.Path) {
		t.Fatal("classification must see this as out-of-workspace")
	}
}

// A `..`-escaping relative proposal canonicalizes to the real outside target.
func TestBridgeProposeEditDotDotOutsideIsCanonical(t *testing.T) {
	ws, outside := wsSandbox(t)
	engine := engineFor(t, ws)

	feedNorm(engine, "extension_ui_request", proposeEditRequest("ui-1", "tc-1", "../outside/secret.txt"))
	if len(engine.state.approvals) != 1 {
		t.Fatalf("approval not registered: %+v", engine.state.approvals)
	}
	appr := engine.state.approvals[0]
	want := filepath.Join(outside, "secret.txt")
	if appr.Path != want || !strings.Contains(appr.Title, want) {
		t.Fatalf("approval must carry the canonical outside path, got Path=%q Title=%q", appr.Path, appr.Title)
	}
	if withinWorkspace(ws, appr.Path) {
		t.Fatal("classification must see this as out-of-workspace")
	}
}

// A symlinked target (file and parent dir) resolves through to its real
// location before the approval is registered.
func TestBridgeProposeEditSymlinkIsCanonical(t *testing.T) {
	ws, outside := wsSandbox(t)
	engine := engineFor(t, ws)
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(ws, "linked.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(ws, "linkdir")); err != nil {
		t.Fatal(err)
	}

	feedNorm(engine, "extension_ui_request", proposeEditRequest("ui-1", "tc-1", "linked.txt"))
	feedNorm(engine, "extension_ui_request", proposeEditRequest("ui-2", "tc-2", "linkdir/secret.txt"))
	if len(engine.state.approvals) != 2 {
		t.Fatalf("expected two approvals, got %+v", engine.state.approvals)
	}
	want := filepath.Join(outside, "secret.txt")
	for _, appr := range engine.state.approvals {
		if appr.Path != want {
			t.Fatalf("symlinked target must canonicalize to %q, got %q", want, appr.Path)
		}
		if appr.Kind != protocol.ApprovalKindProposeEdit {
			t.Fatalf("unexpected kind %q", appr.Kind)
		}
	}
}

// readWorkspaceFile reads through the canonical path (the diff source for
// bridgeProposeEdit): an escaping path resolves to the real file, and a
// missing file still yields "".
func TestReadWorkspaceFileCanonical(t *testing.T) {
	ws, _ := wsSandbox(t)
	engine := engineFor(t, ws)

	if got := engine.readWorkspaceFile("../outside/secret.txt"); got != "outside secret\n" {
		t.Fatalf("readWorkspaceFile = %q", got)
	}
	if got := engine.readWorkspaceFile("missing.txt"); got != "" {
		t.Fatalf("missing file must yield empty, got %q", got)
	}
}