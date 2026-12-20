//go:build !(linux || darwin)

package core

import (
	"fmt"
	"os"
	"path/filepath"
)

// ---------------------------------------------------------------------------
// Content-library entry write — path-based fallback (issue #148).
//
// Platforms without the openat/mkdirat/renameat descriptor chain (linux +
// darwin use that; see content_write_at.go) fall back to the classic
// PID-tmp + rename write. The resolveContainedContentDir guard runs
// immediately before this call, so containment is verified — but the
// subsequent os calls still resolve paths, leaving a residual TOCTOU window:
// a hostile workspace racing a symlink swap between the guard and the
// rename could redirect a single write. On the descriptor platforms that
// window does not exist; here it is accepted and documented.
// ---------------------------------------------------------------------------

func writeLibraryEntry(workspace, slug, name string, data []byte) error {
	dir := contentDirFor(workspace, slug)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	path := filepath.Join(dir, name)
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
