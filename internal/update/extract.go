package update

import (
	"archive/zip"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// extractBundle unzips the release into staging (zip-slip guarded) and
// validates the bundle: <staging>/coconut.app must exist and contain an
// executable Contents/MacOS/coconut.
func extractBundle(staging, zipPath string) error {
	r, err := zip.OpenReader(zipPath)
	if err != nil {
		return newError(CodeExtractionFailed, "cannot open release zip", err)
	}
	defer r.Close()
	stagingRoot := filepath.Clean(staging)
	for _, f := range r.File {
		name := filepath.Clean(f.Name)
		if name == "" || filepath.IsAbs(name) || name == ".." ||
			strings.HasPrefix(name, ".."+string(filepath.Separator)) {
			return newError(CodeExtractionFailed, "zip entry escapes the staging dir: "+f.Name, nil)
		}
		dest := filepath.Join(stagingRoot, name)
		if dest != stagingRoot && !strings.HasPrefix(dest, stagingRoot+string(filepath.Separator)) {
			return newError(CodeExtractionFailed, "zip entry escapes the staging dir: "+f.Name, nil)
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(dest, 0o755); err != nil {
				return newError(CodeExtractionFailed, "cannot create directory", err)
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return newError(CodeExtractionFailed, "cannot create parent directory", err)
		}
		if err := extractFile(f, dest); err != nil {
			return newError(CodeExtractionFailed, "cannot extract "+f.Name, err)
		}
	}
	// Bundle validation: the zip root must hold coconut.app with an
	// executable binary.
	bundle := filepath.Join(stagingRoot, BundleName)
	if info, err := os.Stat(bundle); err != nil || !info.IsDir() {
		return newError(CodeExtractionFailed, fmt.Sprintf("zip has no %s at its root", BundleName), nil)
	}
	bin := filepath.Join(bundle, filepath.FromSlash(BundleBin))
	info, err := os.Stat(bin)
	if err != nil || info.IsDir() {
		return newError(CodeExtractionFailed, "staged bundle has no Contents/MacOS/coconut binary", nil)
	}
	if info.Mode().Perm()&0o111 == 0 {
		return newError(CodeExtractionFailed, "staged binary is not executable", nil)
	}
	return nil
}

func extractFile(f *zip.File, dest string) error {
	src, err := f.Open()
	if err != nil {
		return err
	}
	defer src.Close()
	out, err := os.OpenFile(dest, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, f.Mode().Perm())
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, src); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}
