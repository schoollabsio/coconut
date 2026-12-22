package main

import (
	"os"
	"path/filepath"
	"testing"
)

// writeTestFile creates the file at p (parents included).
func writeTestFile(t *testing.T, p string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
}

// TestResolveExtensionPathEnvOverride pins branch 1 of
// resolveExtensionPath: the COCONUT_EXTENSION env override wins
// verbatim, regardless of any bundled asset on disk.
func TestResolveExtensionPathEnvOverride(t *testing.T) {
	p := filepath.Join(t.TempDir(), "custom", "coconut.ts")
	writeTestFile(t, p)
	t.Setenv("COCONUT_EXTENSION", p)

	if got := resolveExtensionPath(); got != p {
		t.Fatalf("resolveExtensionPath() = %q, want env override %q", got, p)
	}
}

// TestResolveExtensionPathPackagedNextToBinary pins branch 2 of
// resolveExtensionPath (the local-binary packaged check): when the
// sidecar binary resolves to a bundled coconut-pi next to our
// executable, the coconut-extension.ts beside that binary wins over
// the walk-up and the "coconut.ts" last resort.
func TestResolveExtensionPathPackagedNextToBinary(t *testing.T) {
	// resolveExtensionPath anchors on selfPath() — the running test
	// binary — so stage the packaged layout next to it. The test binary
	// lives in a throwaway `go test` build dir; the staged files are
	// removed afterwards.
	binDir := filepath.Dir(selfPath())
	coconutPi := filepath.Join(binDir, "coconut-pi")
	ext := filepath.Join(binDir, "coconut-extension.ts")
	writeTestFile(t, coconutPi)
	writeTestFile(t, ext)
	t.Cleanup(func() {
		os.Remove(coconutPi)
		os.Remove(ext)
	})

	// Make the test hermetic: an empty COCONUT_EXTENSION behaves as
	// unset for resolveExtensionPath.
	t.Setenv("COCONUT_EXTENSION", "")

	got := resolveExtensionPath()
	if got != ext {
		t.Fatalf("resolveExtensionPath() = %q, want the packaged sibling %q", got, ext)
	}
}
