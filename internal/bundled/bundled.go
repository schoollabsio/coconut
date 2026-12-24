// Package bundled locates assets shipped alongside the app's executable
// (packaged builds place them next to the binary; dev layouts put them
// under the repo's build/ tree). It consolidates the asset-resolution
// algorithm that used to be copy-pasted in internal/piadapter
// (ResolveBinary), internal/pilogin (ResolveLoginHelper), and the root
// package (resolveExtensionPath), plus the four near-identical
// file-stat helpers backing them.
package bundled

import (
	"os"
	"path/filepath"
)

// RegularFile reports whether p exists and is not a directory.
func RegularFile(p string) bool {
	info, err := os.Stat(p)
	return err == nil && !info.IsDir()
}

// FindBundledAsset locates a bundled asset relative to anchorPath
// (typically the app's own executable path). It first checks the
// packaged layout: <dir(anchorPath)>/<packagedName>, skipped when
// packagedName is "". Then it walks up from anchorPath's directory
// (bounded to 6 levels) looking for devRelPath joined onto each
// directory.
//
// The walk-up returns the filepath.Abs of the first regular file found
// (falling back to the raw path if filepath.Abs errors); the packaged
// check returns the joined path as-is. If nothing matches, it returns
// "".
func FindBundledAsset(anchorPath, packagedName string, devRelPath []string) string {
	if anchorPath == "" {
		return ""
	}
	dir := filepath.Dir(anchorPath)
	if packagedName != "" {
		if p := filepath.Join(dir, packagedName); RegularFile(p) {
			return p // packaged: next to app binary
		}
	}
	for i := 0; i < 6; i++ {
		if p := filepath.Join(append([]string{dir}, devRelPath...)...); RegularFile(p) {
			if abs, err := filepath.Abs(p); err == nil {
				return abs
			}
			return p
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return ""
}
