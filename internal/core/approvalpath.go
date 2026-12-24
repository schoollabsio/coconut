package core

import (
	"os"
	"path/filepath"
	"strings"
)

// ---------------------------------------------------------------------------
// Approval-surface path canonicalization (issue #151) — compute-and-display
// layer of the package's two-layer containment policy
//
// This package deliberately contains TWO path-containment layers that answer
// different questions. They are NOT interchangeable and must never be merged
// or swapped:
//
//   - Compute-and-display (THIS FILE): resolves a propose_edit target to the
//     file a write would really land on, following every symlink component —
//     including dangling ones — so the approval card's path, title, diff, and
//     out-of-workspace warning reflect the true target (#151). No write goes
//     through this layer; it never gates anything. Do NOT "fix" it to fail
//     closed: TestCanonicalWorkspacePathDanglingSymlink and
//     TestProposeEditApprovalDanglingSymlink pin that a dangling link
//     canonicalizes to the outside file and classifies outside.
//
//   - Fail-closed enforcement (containment.go): every workspace-derived write
//     path refuses any symlink component outright and anchors writes on
//     verified directories (#147/#148). Do NOT weaken it to follow links —
//     that is the exact escape #147/#148 closed.
//
// The reconciliation is one documented policy, not one implementation: see
// the cross-reference in containment.go's header comment.
// ---------------------------------------------------------------------------

// readWorkspaceFile resolves a path against the workspace and reads it.
// Missing files yield "" (creation case).
func (e *Engine) readWorkspaceFile(p string) string {
	return e.readCanonicalFile(e.canonicalWorkspacePath(p))
}

// readCanonicalFile reads an already-canonical absolute path; missing files
// yield "" (the creation case).
func (e *Engine) readCanonicalFile(full string) string {
	b, err := os.ReadFile(full)
	if err != nil {
		return ""
	}
	return string(b)
}

// workspaceRoot is the canonicalized workspace directory itself: symlink
// components resolved so containment comparisons line up with the canonical
// targets produced by canonicalWorkspacePath. Falls back to the lexical value
// when the workspace directory itself cannot be resolved (should not happen —
// the sidecar is launched inside it).
func (e *Engine) workspaceRoot() string {
	ws := e.state.workspacePath
	if ws == "" {
		return ws
	}
	if resolved, err := filepath.EvalSymlinks(ws); err == nil {
		return resolved
	}
	return ws
}

// canonicalWorkspacePath resolves a propose_edit target to its canonical
// absolute form (issue #151): relative paths resolve against the workspace,
// then every symlink component is followed — including dangling ones — and
// the un-existing tail is appended verbatim, so an absolute path outside the
// workspace, a `..`-escaping relative path, a symlinked file, a symlinked
// parent dir, and a dangling symlink all canonicalize to the file that would
// really be written. This is the approval surface's single source of truth
// for the target: the diff, the title, and ApprovalRequest.Path all use it.
func (e *Engine) canonicalWorkspacePath(p string) string {
	full := p
	if !filepath.IsAbs(full) {
		full = filepath.Join(e.state.workspacePath, p)
	}
	return canonicalizeSymlinks(full)
}

// maxSymlinkHops caps the symlink hops canonicalizeSymlinks will follow. Real
// link chains are shallow; the cap only terminates pathological input (a link
// loop). A write through such a path fails on the host's own ELOOP guard
// anyway, so falling back to the lexical spelling cannot create a file.
const maxSymlinkHops = 255

// canonicalizeSymlinks resolves an absolute path to where a write to it would
// really land, following every symlink component — INCLUDING dangling ones.
//
// filepath.EvalSymlinks alone is not enough: a dangling symlink (whose target
// does not exist yet) makes it fail, and a naive walk-up-to-the-nearest-
// existing-ancestor keeps the link's benign in-workspace spelling, so the
// write then follows the dangling link and creates the file OUTSIDE the
// workspace while containment saw "inside". So when resolution fails but the
// entry itself is a symlink (lstat succeeds), the link target is followed
// regardless of whether it exists — a write through a dangling symlink
// CREATES the target file whenever its parent directory exists — and the
// missing tail is re-appended on top.
//
// If a component cannot be resolved at all (symlink loop, unreadable link, a
// race that removes an entry mid-walk), the lexical path is kept: the write
// then fails on the host on exactly the component that could not be resolved,
// so it cannot silently create a file somewhere else.
func canonicalizeSymlinks(abs string) string {
	var tail []string // un-existing trailing components, re-appended verbatim
	cur := abs
	for hops := 0; ; {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			if len(tail) == 0 {
				return resolved
			}
			return filepath.Join(append([]string{resolved}, tail...)...)
		}
		if fi, lerr := os.Lstat(cur); lerr == nil && fi.Mode()&os.ModeSymlink != 0 {
			if hops >= maxSymlinkHops {
				// Pathological chain (a link loop): stop and keep the original
				// lexical spelling. The write fails on the host's own ELOOP guard,
				// so nothing can be created through it.
				return abs
			}
			// `cur` is a symlink whose resolution failed — its target is dangling
			// (or has missing components). Follow the link anyway: that is where
			// the write would go.
			if tgt, rerr := os.Readlink(cur); rerr == nil {
				hops++
				if filepath.IsAbs(tgt) {
					cur = tgt
				} else {
					cur = filepath.Join(filepath.Dir(cur), tgt)
				}
				continue
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			// Reached the filesystem root without a resolvable ancestor; keep the
			// lexically resolved path.
			return abs
		}
		tail = append([]string{filepath.Base(cur)}, tail...)
		cur = parent
	}
}

// isInsideWorkspace reports whether an already-canonical path is the workspace
// itself or lies inside it. String containment only — callers canonicalize
// first, so no `..` or symlink spelling survives. A workspace at the
// filesystem root ("/") must not build a "//" prefix (everything would
// classify as outside): the separator is only appended when missing.
func (e *Engine) isInsideWorkspace(canonical string) bool {
	ws := e.workspaceRoot()
	if canonical == ws {
		return true
	}
	prefix := ws
	if !strings.HasSuffix(prefix, string(os.PathSeparator)) {
		prefix += string(os.PathSeparator)
	}
	return strings.HasPrefix(canonical, prefix)
}
