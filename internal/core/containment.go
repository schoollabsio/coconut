package core

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// ---------------------------------------------------------------------------
// Workspace containment guards (issues #147 and #148)
//
// Cross-reference: approvalpath.go holds the complementary compute-and-display canonicalization layer (approval surface, #151); the two layers are not interchangeable.
//
// The workspace is untrusted input: a repository can commit symlinks under
// .coconut/ (e.g. .coconut/sessions -> /tmp/victim), and every path derived
// from the workspace (session dirs, agent dirs, the system prompt, the legacy
// migration moves, show_content reads and writes) could then silently follow the
// symlink OUTSIDE the workspace. Complementary guards live here, and all of
// them fail closed on any symlink component or any resolution outside the
// workspace:
//
//   - workspaceRoot / resolveContained / verifyContainedDir (#147): path-
//     resolution guards returning a typed *containmentError
//     (errors.Is(err, ErrNotContained)). Used by the slug/migration/rename/
//     adoption write paths and the system-prompt write.
//   - openContainedSubdir (#148): the creating dir-descriptor (os.Root) guard
//     used by the show_content write path, so that operations after
//     verification are anchored on a file descriptor and cannot be redirected
//     by a later path swap.
//   - openContainedDirForRead (#286): the read-side counterpart of that
//     descriptor guard. It refuses any symlink component (inside *or* outside
//     the workspace) and any non-directory, it never creates a missing
//     component, and it returns an *os.Root anchored on the verified directory
//     for the content library's read paths.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Path-resolution guards (#147)
//
// The check walks EVERY component under the workspace root with Lstat —
// verifying only the final component leaves the ancestors open — and rejects
// symlink components even when they point back INSIDE the workspace (a
// symlinked .coconut is a broken ownership model either way). A path whose
// not-yet-existing tail is appended to a verified real ancestor is contained
// by construction.
// ---------------------------------------------------------------------------

// ErrNotContained is the sentinel returned (wrapped) by every containment
// guard when a workspace-derived path resolves outside the workspace.
var ErrNotContained = errors.New("path is not contained in the workspace")

// containmentError is the typed error produced by the guards: the path did
// not resolve inside the resolved workspace root (symlink component or
// lexical escape).
type containmentError struct {
	path string
	root string
}

func (e *containmentError) Error() string {
	return fmt.Sprintf("%s does not resolve inside workspace %s", e.path, e.root)
}

func (e *containmentError) Unwrap() error { return ErrNotContained }

// workspaceRoot is a workspace whose root has been resolved with
// EvalSymlinks; raw keeps the path as given so workspace-derived paths can
// be made relative to it before component verification.
type workspaceRoot struct {
	raw      string
	resolved string
}

// resolveWorkspaceRoot resolves the workspace root itself (it may sit behind
// a symlink, e.g. on macOS where /var → /private/var) and returns a
// workspaceRoot for the containment guards. It fails closed when the root
// cannot be resolved at all.
func resolveWorkspaceRoot(workspace string) (workspaceRoot, error) {
	resolved, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return workspaceRoot{}, fmt.Errorf("workspace root %q: %w", workspace, err)
	}
	return workspaceRoot{raw: filepath.Clean(workspace), resolved: filepath.Clean(resolved)}, nil
}

// resolveContained verifies that a workspace-derived path resolves inside
// the resolved workspace root and returns the fully resolved path. It
// rejects:
//   - lexical escapes (".." components that leave the workspace),
//   - any symlink component under the workspace (even one pointing back
//     inside the workspace),
//   - non-directory intermediate components,
//   - a fully resolved path that lands outside the resolved root.
//
// A path that does not exist yet is allowed (writes create it): the deepest
// existing ancestor is verified, and the missing tail is contained by
// construction.
func (w workspaceRoot) resolveContained(path string) (string, error) {
	abs := filepath.Clean(path)
	rel, err := filepath.Rel(w.raw, abs)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", &containmentError{path: abs, root: w.resolved}
	}
	if rel == "." {
		return w.resolved, nil
	}
	// Walk every component under the workspace root with Lstat.
	cur := w.raw
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		if err != nil {
			if os.IsNotExist(err) {
				break // missing tail: contained by construction
			}
			return "", err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", &containmentError{path: cur, root: w.resolved}
		}
		if !info.IsDir() && cur != abs {
			return "", &containmentError{path: abs, root: w.resolved}
		}
	}
	// Defense in depth: resolve the full path (deepest existing ancestor if
	// the tail is missing) and verify it stays inside the resolved root.
	resolved, err := resolveExisting(abs)
	if err != nil {
		return "", err
	}
	if !containedWithin(w.resolved, resolved) {
		return "", &containmentError{path: abs, root: w.resolved}
	}
	return resolved, nil
}

// verifyContainedDir is resolveContained plus a real-directory check: the
// path must exist and resolve to a real (non-symlink) directory inside the
// resolved workspace root.
func (w workspaceRoot) verifyContainedDir(path string) (string, error) {
	resolved, err := w.resolveContained(path)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", fmt.Errorf("%s: %w", path, err)
	}
	if !info.IsDir() {
		return "", &containmentError{path: path, root: w.resolved}
	}
	return resolved, nil
}

// containedWithin reports whether p is root itself or a descendant of it.
func containedWithin(root, p string) bool {
	return p == root || strings.HasPrefix(p, root+string(filepath.Separator))
}

// resolveExisting resolves symlinks in path; when path itself (or a trailing
// component) does not exist yet, the deepest existing ancestor is resolved
// and the missing tail is appended to it.
func resolveExisting(path string) (string, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err == nil {
		return resolved, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	parent := filepath.Dir(path)
	if parent == path {
		return "", err
	}
	resolvedParent, err := resolveExisting(parent)
	if err != nil {
		return "", err
	}
	return filepath.Join(resolvedParent, filepath.Base(path)), nil
}

// ---------------------------------------------------------------------------
// Dir-descriptor guard (#148)
//
// The workspace is untrusted input: a malicious workspace can point any of
// its own directories at sensitive locations outside it via symlinks. Any
// backend write derived from a workspace path must therefore verify — and
// then anchor on — real directories only, so that a symlinked component
// (at any depth) can never redirect a write outside the workspace.
//
// openContainedSubdir provides that guarantee with dir-descriptor semantics:
//
//   - The workspace itself is resolved with EvalSymlinks first, so a
//     legitimately symlinked workspace path (e.g. macOS /tmp → /private/tmp,
//     or a user-chosen symlink to their project) anchors at its real
//     directory. That resolved directory is the trust anchor.
//   - Every component below it is then opened with os.Root. os.Root alone
//     only refuses symlinks that ESCAPE the root; a symlink whose target
//     stays within the root is followed. So each component is first checked
//     with Lstat (which never follows symlinks) and any symlink — pointing
//     inside the workspace or outside it, at any depth including the final
//     one — is refused with an error before the open is even attempted.
//   - The returned *os.Root is bound to a directory file descriptor. All
//     subsequent operations through it (OpenFile, Rename, Mkdir, …) are
//     resolved relative to that descriptor, so swapping the on-disk path
//     after the open cannot redirect them: there is no check-then-use
//     (TOCTOU) window between containment verification and the write.
//
// Missing components are created as real directories (mkdir through the
// parent's descriptor — also symlink-safe). Any symlink component,
// non-directory component, or unresolved workspace fails closed with an
// error; callers must not fall back to plain path-based access.
//
// Residual race: an attacker could swap a real component for a symlink
// between the Lstat check and the OpenRoot call. That window cannot escape
// the workspace — os.Root still refuses any link escaping the root at open
// time — and a purely internal redirect is caught by the Lstat guard
// whenever it exists before the open.
// ---------------------------------------------------------------------------

// openContainedDirForRead returns the directory at workspace/parts… as an
// *os.Root anchored on a directory file descriptor, refusing (with an error)
// any symlinked component — inside OR outside the workspace — on the way down.
//
// It is the read-side sibling of openContainedSubdir and differs in exactly
// one way that matters: it is non-creating. A missing component is an error,
// never an Mkdir, so a passive read cannot mutate the workspace (a scan of a
// workspace with no content/ child must not gain one, and the "missing dir →
// empty library" contract stays intact). The verification walks every
// component with Lstat through the #147 guards and then requires the result to
// be a real directory, so the returned descriptor is anchored on verified
// real directories only.
//
// The caller owns the returned Root and must Close it.
func openContainedDirForRead(workspace string, parts ...string) (*os.Root, error) {
	if workspace == "" {
		return nil, errors.New("empty workspace path")
	}
	ws, err := resolveWorkspaceRoot(workspace)
	if err != nil {
		return nil, err
	}
	target := filepath.Join(append([]string{ws.raw}, parts...)...)
	// verifyContainedDir is the Lstat-walk: it refuses a symlink component (or a
	// non-directory component) at any depth and errors on a missing one instead
	// of creating it.
	verified, err := ws.verifyContainedDir(target)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(verified)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", target, err)
	}
	return root, nil
}

// openContainedSubdir returns the directory at workspace/parts… as an
// *os.Root anchored on a directory file descriptor, refusing (with an error)
// any symlinked component on the way down. The caller owns the returned Root
// and must Close it.
func openContainedSubdir(workspace string, parts ...string) (*os.Root, error) {
	if workspace == "" {
		return nil, errors.New("empty workspace path")
	}
	wsReal, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return nil, fmt.Errorf("workspace %q: %w", workspace, err)
	}
	root, err := os.OpenRoot(wsReal)
	if err != nil {
		return nil, fmt.Errorf("workspace %q: %w", workspace, err)
	}
	rel := ""
	cur := root
	for _, part := range parts {
		rel = filepath.Join(rel, part)
		child, err := openContainedChild(cur, part)
		if err != nil {
			cur.Close()
			return nil, fmt.Errorf("%s: %w", rel, err)
		}
		cur.Close()
		cur = child
	}
	return cur, nil
}

// openContainedChild opens one real-directory child of dir, refusing
// symlinks, or creates it as a real directory when it does not exist yet.
func openContainedChild(dir *os.Root, part string) (*os.Root, error) {
	// Fail-closed symlink guard: os.Root only refuses symlinks that escape
	// the root and follows ones that point inside it, which would let a
	// malicious workspace redirect writes to any directory within itself
	// (e.g. a relative ".coconut -> ." chain landing writes at the
	// workspace root). Lstat never follows symlinks, so refuse every link
	// component here, before the open. (See the race note above openContainedSubdir.)
	if fi, err := dir.Lstat(part); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("%s is a symlink; refusing (fail closed)", part)
		}
		child, err := dir.OpenRoot(part)
		if err != nil {
			// Non-directory (or raced symlink escaping the root): fail closed.
			return nil, err
		}
		return child, nil
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	if err := dir.Mkdir(part, 0o755); err != nil && !errors.Is(err, fs.ErrExist) {
		return nil, err
	}
	// Re-open: if a concurrent creator raced us with a symlink, OpenRoot
	// refuses it (fail closed) rather than following.
	return dir.OpenRoot(part)
}
