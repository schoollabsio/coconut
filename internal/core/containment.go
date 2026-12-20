package core

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

// ---------------------------------------------------------------------------
// Workspace containment (#148)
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
//
// This helper is deliberately generic so the other workspace-derived write
// paths (ensureAgentDir, writeSystemPrompt, migrateLegacyLayout — tracked by
// #147) can adopt it without duplicating the logic.
// ---------------------------------------------------------------------------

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
