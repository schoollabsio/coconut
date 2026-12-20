package core

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// ---------------------------------------------------------------------------
// Workspace containment (issue #147)
//
// The workspace is untrusted input: a repository can commit symlinks under
// .coconut/, and every workspace-derived path (agent dirs, session dirs,
// the system prompt, the legacy-migration source/destination) is resolved
// through them by os.MkdirAll / os.Stat / os.Rename. Before any of those
// primitives touch a workspace-derived path, the path is verified here:
//
//   - the workspace root is resolved with EvalSymlinks (the resolved root is
//     the containment boundary — the workspace itself may legitimately sit
//     behind a symlink the user chose),
//   - every path component inside the workspace is Lstat'd: a symlink
//     component is rejected even if its target would resolve back inside
//     the workspace,
//   - the result is re-resolved and verified to stay inside the resolved
//     workspace root (defense in depth).
//
// Fail closed everywhere: a violation is a typed error (matching
// ErrContainment via errors.Is), never a silent skip and never a write or
// move outside the workspace. The helper is shared by the migration path,
// ensureAgentDir, writeSystemPrompt, applyPendingRename and
// adoptLegacySessionFile; the show_content write path (#148) may adopt it
// later but is deliberately NOT wired onto it here.
// ---------------------------------------------------------------------------

// ErrContainment is the sentinel for every workspace containment violation.
// Wrap it with errors.Is to test: a containment error always matches.
var ErrContainment = errors.New("workspace containment violation")

// containmentError carries the offending path and a human-readable reason.
type containmentError struct {
	path   string
	reason string
}

func (e *containmentError) Error() string {
	return fmt.Sprintf("containment: %s: %s (%v)", e.path, e.reason, ErrContainment)
}

func (e *containmentError) Is(target error) bool { return target == ErrContainment }

func containmentf(path, format string, args ...any) error {
	return &containmentError{path: path, reason: fmt.Sprintf(format, args...)}
}

// resolveWorkspaceRoot resolves the workspace root to a fully symlink-free
// absolute directory and returns it. The root is the containment boundary:
// the workspace may itself sit behind a symlink the user chose (a symlinked
// root is fine — it is resolved, not rejected); what must never happen is a
// workspace-DERIVED path resolving outside it.
func resolveWorkspaceRoot(workspace string) (string, error) {
	if workspace == "" {
		return "", containmentf(workspace, "workspace path is empty")
	}
	resolved, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return "", containmentf(workspace, "workspace root cannot be resolved: %v", err)
	}
	info, err := os.Lstat(resolved)
	if err != nil || !info.IsDir() {
		return "", containmentf(workspace, "workspace root is not a directory")
	}
	return resolved, nil
}

// staysInsideWorkspace reports whether resolved lies at or below root.
func staysInsideWorkspace(root, resolved string) bool {
	rel, err := filepath.Rel(root, resolved)
	if err != nil {
		return false
	}
	rel = filepath.ToSlash(rel)
	return rel != ".." && !strings.HasPrefix(rel, "../")
}

// resolveContained resolves a workspace-derived path against the resolved
// workspace root and returns the resolved absolute path.
//
// Every component of the path inside the workspace is Lstat'd: a symlink
// component is a typed error even when its target would resolve back inside
// the workspace (the ownership model treats .coconut/ as real directories —
// a symlinked component means the layout is corrupted or attacker-shaped,
// and following it is exactly the hole being closed). Missing trailing
// components are fine (the path may not exist yet — callers create it);
// when requireDir is true the path must exist and be a real (non-symlink)
// directory. As defense in depth the result is re-resolved with
// EvalSymlinks and verified to stay inside the resolved workspace root.
func resolveContained(workspace, path string, requireDir bool) (string, error) {
	root, err := resolveWorkspaceRoot(workspace)
	if err != nil {
		return "", err
	}
	absWorkspace, err := filepath.Abs(workspace)
	if err != nil {
		return "", containmentf(path, "cannot make absolute: %v", err)
	}
	absPath, err := filepath.Abs(path)
	if err != nil {
		return "", containmentf(path, "cannot make absolute: %v", err)
	}
	rel, err := filepath.Rel(absWorkspace, absPath)
	if err != nil {
		return "", containmentf(path, "not under the workspace: %v", err)
	}
	rel = filepath.ToSlash(rel)
	if rel == ".." || strings.HasPrefix(rel, "../") {
		return "", containmentf(path, "path escapes the workspace")
	}

	// Walk the existing prefix of the original path component by component;
	// reject any symlink component. Components past the first missing one
	// cannot be symlinks and stay lexical.
	cur := absWorkspace
	for _, part := range strings.Split(rel, "/") {
		if part == "" || part == "." {
			continue
		}
		cur = filepath.Join(cur, part)
		info, lerr := os.Lstat(cur)
		if lerr != nil {
			break // does not exist: the remainder is resolved lexically
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", containmentf(path, "symlink component %q", cur)
		}
	}

	resolved := filepath.Join(root, rel)
	if requireDir {
		info, err := os.Lstat(resolved)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return "", containmentf(path, "not a real directory")
		}
	}
	// Defense in depth: re-resolve and confirm containment (guards against
	// anything the component walk could not see, e.g. a race).
	if _, err := os.Lstat(resolved); err == nil {
		reresolved, err := filepath.EvalSymlinks(resolved)
		if err != nil || !staysInsideWorkspace(root, reresolved) {
			return "", containmentf(path, "resolved destination escapes the workspace")
		}
	}
	return resolved, nil
}
