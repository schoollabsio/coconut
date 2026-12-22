package piadapter

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveBinaryPackagedLayout(t *testing.T) {
	dir := t.TempDir()
	// Packaged layout: <MacOS>/coconut (self) + <MacOS>/coconut-pi (sidecar).
	self := filepath.Join(dir, "coconut")
	sidecar := filepath.Join(dir, "coconut-pi")
	for _, p := range []string{self, sidecar} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if got := ResolveBinary(self); got != sidecar {
		t.Fatalf("ResolveBinary = %q, want %q", got, sidecar)
	}
}

func TestResolveBinaryFallsBackToPATH(t *testing.T) {
	dir := t.TempDir()
	self := filepath.Join(dir, "coconut")
	if err := os.WriteFile(self, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := ResolveBinary(self); got != "pi" {
		t.Fatalf("ResolveBinary = %q, want PATH fallback %q", got, "pi")
	}
}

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
// ResolveExtensionPath: the COCONUT_EXTENSION env override wins
// verbatim, regardless of any bundled asset on disk.
func TestResolveExtensionPathEnvOverride(t *testing.T) {
	p := filepath.Join(t.TempDir(), "custom", "coconut.ts")
	writeTestFile(t, p)
	t.Setenv("COCONUT_EXTENSION", p)

	if got := ResolveExtensionPath(filepath.Join(t.TempDir(), "coconut")); got != p {
		t.Fatalf("ResolveExtensionPath() = %q, want env override %q", got, p)
	}
}

// TestResolveExtensionPathPackagedNextToBinary pins branch 2 of
// ResolveExtensionPath (the local-binary packaged check): when the
// sidecar binary resolves to a bundled coconut-pi next to the anchor,
// the coconut-extension.ts beside that binary wins over the walk-up
// and the "coconut.ts" last resort.
func TestResolveExtensionPathPackagedNextToBinary(t *testing.T) {
	dir := t.TempDir()
	self := filepath.Join(dir, "coconut")
	writeTestFile(t, self)
	writeTestFile(t, filepath.Join(dir, "coconut-pi"))
	ext := filepath.Join(dir, "coconut-extension.ts")
	writeTestFile(t, ext)

	// Make the test hermetic: an empty COCONUT_EXTENSION behaves as
	// unset for ResolveExtensionPath.
	t.Setenv("COCONUT_EXTENSION", "")

	if got := ResolveExtensionPath(self); got != ext {
		t.Fatalf("ResolveExtensionPath() = %q, want the packaged sibling %q", got, ext)
	}
}

// TestResolveExtensionPathDevWalkUp pins branch 3: with no packaged
// sidecar, the walk-up from the anchor's dir finds the dev-layout
// pi-extension/coconut.ts (here two levels up, as build/bin/<exe> is).
func TestResolveExtensionPathDevWalkUp(t *testing.T) {
	dir := t.TempDir()
	self := filepath.Join(dir, "build", "bin", "coconut")
	writeTestFile(t, self)
	ext := filepath.Join(dir, "pi-extension", "coconut.ts")
	writeTestFile(t, ext)

	t.Setenv("COCONUT_EXTENSION", "")

	if got := ResolveExtensionPath(self); got != ext {
		t.Fatalf("ResolveExtensionPath() = %q, want the walk-up hit %q", got, ext)
	}
}

// TestResolveExtensionPathLastResort pins the final fallback: with an
// empty anchor (selfPath() failure) and no env override, ResolveExtensionPath
// returns the visible-error "coconut.ts" last resort.
func TestResolveExtensionPathLastResort(t *testing.T) {
	t.Setenv("COCONUT_EXTENSION", "")

	if got := ResolveExtensionPath(""); got != "coconut.ts" {
		t.Fatalf("ResolveExtensionPath(\"\") = %q, want last-resort %q", got, "coconut.ts")
	}
}
