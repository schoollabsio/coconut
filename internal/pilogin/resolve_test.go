package pilogin

import (
	"os"
	"path/filepath"
	"testing"
)

// writeResolveFixture creates the file at p (parents included).
func writeResolveFixture(t *testing.T, p string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

// TestResolveLoginHelperEnvOverride pins the COCONUT_LOGIN_HELPER
// override: it wins verbatim, regardless of any bundled asset on disk.
func TestResolveLoginHelperEnvOverride(t *testing.T) {
	p := filepath.Join(t.TempDir(), "custom-login")
	writeResolveFixture(t, p)
	t.Setenv("COCONUT_LOGIN_HELPER", p)

	if got := ResolveLoginHelper(filepath.Join(t.TempDir(), "coconut")); got != p {
		t.Fatalf("ResolveLoginHelper() = %q, want env override %q", got, p)
	}
}

// TestResolveLoginHelperPackagedLayout pins the packaged branch:
// coconut-login next to the app executable wins over the dev walk-up.
func TestResolveLoginHelperPackagedLayout(t *testing.T) {
	dir := t.TempDir()
	self := filepath.Join(dir, "coconut")
	writeResolveFixture(t, self)
	helper := filepath.Join(dir, "coconut-login")
	writeResolveFixture(t, helper)

	t.Setenv("COCONUT_LOGIN_HELPER", "")

	if got := ResolveLoginHelper(self); got != helper {
		t.Fatalf("ResolveLoginHelper() = %q, want packaged sibling %q", got, helper)
	}
}

// TestResolveLoginHelperDevRelPath pins the dev branch: with no packaged
// helper, the walk-up from build/bin finds build/sidecar/coconut-login.
func TestResolveLoginHelperDevRelPath(t *testing.T) {
	dir := t.TempDir()
	self := filepath.Join(dir, "build", "bin", "coconut")
	writeResolveFixture(t, self)
	helper := filepath.Join(dir, "build", "sidecar", "coconut-login")
	writeResolveFixture(t, helper)

	t.Setenv("COCONUT_LOGIN_HELPER", "")

	if got := ResolveLoginHelper(self); got != helper {
		t.Fatalf("ResolveLoginHelper() = %q, want dev walk-up hit %q", got, helper)
	}
}

// TestResolveLoginHelperPathFallback pins the last resort: with no env
// override and nothing bundled on disk, ResolveLoginHelper returns the
// bare "coconut-login" name for PATH lookup.
func TestResolveLoginHelperPathFallback(t *testing.T) {
	self := filepath.Join(t.TempDir(), "coconut")
	writeResolveFixture(t, self)

	t.Setenv("COCONUT_LOGIN_HELPER", "")

	if got := ResolveLoginHelper(self); got != "coconut-login" {
		t.Fatalf("ResolveLoginHelper() = %q, want PATH fallback %q", got, "coconut-login")
	}
}
