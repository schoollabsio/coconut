package core

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// ---------------------------------------------------------------------------
// Workspace containment helpers (#147)
//
// The workspace is untrusted input: a repository can commit .coconut/... as
// symlinks, and every workspace-derived write/move (migration, ensureAgentDir,
// writeSystemPrompt, applyPendingRename, adoptLegacySessionFile) derives its
// source and destination paths from it. These helpers verify that a path
// derived from the workspace actually resolves INSIDE the resolved workspace
// root before any filesystem mutation follows it. Callers must fail closed on
// a *ContainmentError: no write, no move, nothing outside the workspace.
//
// The helper is deliberately shared so that future write paths (e.g. the
// show_content persistence path tracked by #148) can adopt the same check.
// ---------------------------------------------------------------------------

// ContainmentError reports a path that could not be verified to resolve
// inside the resolved workspace root — a symlinked or non-directory path
// component, or a lexical/resolved escape from the workspace.
type ContainmentError struct {
	Path   string
	Reason string
}

func (e *ContainmentError) Error() string {
	return fmt.Sprintf("path containment (%s): %s", e.Reason, e.Path)
}

// resolveWorkspaceRoot returns the workspace root with symlinks resolved
// (EvalSymlinks). Every containment check measures against this resolved
// root, so a symlinked workspace parent cannot smuggle paths outside it.
func resolveWorkspaceRoot(workspace string) (string, error) {
	root, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return "", &ContainmentError{Path: workspace, Reason: "workspace root does not resolve: " + err.Error()}
	}
	return root, nil
}

// resolveContained verifies that p — a path derived from workspace — resolves
// inside the resolved workspace root, and returns the resolved path:
//
//   - p must be lexically contained in workspace (never escaping via ".."),
//   - every path component from the workspace root down to p must Lstat as a
//     real, non-symlink path (the whole ancestor chain is checked, not just
//     the final component),
//   - if p exists, its EvalSymlinks form must equal the workspace root or
//     start with the workspace root + separator.
//
// Missing trailing components are allowed (paths that do not exist yet, e.g.
// a fresh agent dir); all existing components up to them are still verified.
func resolveContained(workspace, p string) (string, error) {
	root, err := resolveWorkspaceRoot(workspace)
	if err != nil {
		return "", err
	}
	return resolveContainedInRoot(workspace, root, p)
}

// resolveContainedInRoot is resolveContained with a pre-resolved workspace
// root (for callers that check several paths against one root).
func resolveContainedInRoot(workspace, root, p string) (string, error) {
	tail, err := filepath.Rel(workspace, p)
	if err != nil {
		return "", &ContainmentError{Path: p, Reason: "not under workspace: " + err.Error()}
	}
	if tail == ".." || strings.HasPrefix(tail, ".."+string(filepath.Separator)) {
		return "", &ContainmentError{Path: p, Reason: "escapes workspace"}
	}
	resolved := root
	if tail != "." {
		for _, comp := range strings.Split(tail, string(filepath.Separator)) {
			resolved = filepath.Join(resolved, comp)
			fi, err := os.Lstat(resolved)
			if err != nil {
				if os.IsNotExist(err) {
					break // remainder not on disk yet; every ancestor is verified
				}
				return "", &ContainmentError{Path: p, Reason: err.Error()}
			}
			if fi.Mode()&os.ModeSymlink != 0 {
				return "", &ContainmentError{Path: resolved, Reason: "symlink component"}
			}
		}
	}
	// Defense in depth: when the path exists, its symlink-resolved form must
	// still be the workspace root itself or a child of it.
	if eval, err := filepath.EvalSymlinks(p); err == nil {
		if eval != root && !strings.HasPrefix(eval, root+string(filepath.Separator)) {
			return "", &ContainmentError{Path: p, Reason: "resolved outside workspace"}
		}
	}
	return resolved, nil
}

// verifyContainedDir is resolveContained for paths that must already exist as
// real directories (e.g. the legacy sessions root before it is removed).
func verifyContainedDir(workspace, p string) (string, error) {
	resolved, err := resolveContained(workspace, p)
	if err != nil {
		return "", err
	}
	fi, err := os.Stat(resolved)
	if err != nil {
		return "", &ContainmentError{Path: p, Reason: "not accessible: " + err.Error()}
	}
	if !fi.IsDir() {
		return "", &ContainmentError{Path: p, Reason: "not a directory"}
	}
	return resolved, nil
}
