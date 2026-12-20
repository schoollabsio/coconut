//go:build linux || darwin

package core

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// ---------------------------------------------------------------------------
// Content-library entry write — pinned directory-descriptor path (issue #148).
//
// The entry is written through a chain of directory descriptors opened with
// O_NOFOLLOW|O_DIRECTORY, starting at the resolved workspace root and walking
// .coconut → agents → <slug> → content one component at a time via openat.
// Because every step is anchored to a descriptor and refuses to follow a
// symlinked final component, no filesystem operation in this path can be
// redirected outside the workspace — not even if a hostile workspace swaps a
// component for a symlink between the resolveContainedContentDir guard and
// the write (no TOCTOU window in the write itself).
// ---------------------------------------------------------------------------

// writeLibraryEntry atomically persists one content-library entry
// (<name>.<pid>.tmp + rename, 0600) inside the agent's content dir, using
// only descriptor-relative operations that cannot follow symlinks.
func writeLibraryEntry(workspace, slug, name string, data []byte) error {
	wsReal, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return err
	}
	// The workspace root itself is fully resolved above, so a plain open is
	// symlink-free; every component below it is opened via openat+O_NOFOLLOW.
	rootFd, err := unix.Open(wsReal, unix.O_RDONLY|unix.O_DIRECTORY, 0)
	if err != nil {
		return err
	}
	dirFd, err := openComponentChain(rootFd, slug) // takes ownership of rootFd
	if err != nil {
		return err
	}
	defer unix.Close(dirFd)

	tmp, err := writeTempEntry(dirFd, name, data)
	if err != nil {
		return err
	}
	if err := unix.Renameat(dirFd, tmp, dirFd, name); err != nil {
		_ = unix.Unlinkat(dirFd, tmp, 0)
		return err
	}
	return nil
}

// openComponentChain walks .coconut → agents → <slug> → content from dirFd,
// opening each component with O_NOFOLLOW|O_DIRECTORY (creating missing ones
// with mkdirat) and returns the descriptor for the content dir. It takes
// ownership of dirFd: exactly one descriptor is closed per failed component
// (or as the walk descends), so the caller owns only the returned fd.
func openComponentChain(dirFd int, slug string) (int, error) {
	fd := dirFd
	for _, comp := range []string{".coconut", "agents", slug, "content"} {
		child, err := unix.Openat(fd, comp, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
		if err != nil {
			if !errors.Is(err, unix.ENOENT) {
				unix.Close(fd)
				return -1, err
			}
			// Missing: create it through the (verified real) parent dir. A
			// concurrent creator wins with EEXIST; either way the component
			// below is re-opened with O_NOFOLLOW, so a swapped symlink fails.
			if err := unix.Mkdirat(fd, comp, 0o755); err != nil && !errors.Is(err, unix.EEXIST) {
				unix.Close(fd)
				return -1, err
			}
			if child, err = unix.Openat(fd, comp, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0); err != nil {
				unix.Close(fd)
				return -1, err
			}
		}
		unix.Close(fd)
		fd = child
	}
	return fd, nil
}

// writeTempEntry creates <name>.<pid>.tmp (O_CREAT|O_EXCL|O_NOFOLLOW, 0600)
// through dirFd and writes data into it, returning the temp file's name for
// the caller's rename. A stale tmp from an earlier crashed run is skipped
// with a numeric suffix rather than blocking the write.
func writeTempEntry(dirFd int, name string, data []byte) (string, error) {
	for attempt := 0; ; attempt++ {
		tmp := fmt.Sprintf("%s.%d.tmp", name, os.Getpid())
		if attempt > 0 {
			tmp = fmt.Sprintf("%s.%d.tmp.%d", name, os.Getpid(), attempt)
		}
		fd, err := unix.Openat(dirFd, tmp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW, 0o600)
		if err != nil {
			if errors.Is(err, unix.EEXIST) && attempt < 8 {
				continue
			}
			return "", err
		}
		written := 0
		for written < len(data) {
			n, werr := unix.Write(fd, data[written:])
			if werr != nil {
				unix.Close(fd)
				_ = unix.Unlinkat(dirFd, tmp, 0)
				return "", werr
			}
			written += n
		}
		if cerr := unix.Close(fd); cerr != nil {
			_ = unix.Unlinkat(dirFd, tmp, 0)
			return "", cerr
		}
		return tmp, nil
	}
}
