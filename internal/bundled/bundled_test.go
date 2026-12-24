package bundled

import (
	"os"
	"path/filepath"
	"testing"
)

// mustWrite creates the file at p (parents included).
func mustWrite(t *testing.T, p string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
}

// The packaged sibling next to the anchor wins over the walk-up, even
// when the dev layout also exists.
func TestFindBundledAssetPackagedSiblingWins(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "coconut")
	packaged := filepath.Join(dir, "coconut-pi")
	mustWrite(t, exe)
	mustWrite(t, packaged)
	mustWrite(t, filepath.Join(dir, "build", "sidecar", "coconut-pi"))

	got := FindBundledAsset(exe, "coconut-pi", []string{"build", "sidecar", "coconut-pi"})
	if got != packaged {
		t.Fatalf("FindBundledAsset = %q, want packaged %q", got, packaged)
	}
}

// With no packaged sibling, the bounded walk-up finds a nested
// build/sidecar/<name> from a deep dir (several levels up).
func TestFindBundledAssetWalkUpFindsNestedDevPath(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, filepath.Join(root, "build", "sidecar", "coconut-login"))
	// Anchor several levels below root, exercising the parent walk.
	deep := filepath.Join(root, "bin", "coconut.app", "Contents", "MacOS", "coconut")
	if err := os.MkdirAll(filepath.Dir(deep), 0o755); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(deep, "self-exists")) // anchor itself exists

	got := FindBundledAsset(deep, "", []string{"build", "sidecar", "coconut-login"})
	want := filepath.Join(root, "build", "sidecar", "coconut-login")
	if abs, err := filepath.Abs(want); err == nil {
		want = abs
	}
	if got != want {
		t.Fatalf("FindBundledAsset = %q, want %q", got, want)
	}
}

// The walk-up is bounded to 6 levels: it checks the anchor's dir plus
// 5 ancestors and never looks beyond. Pinning both sides of the bound:
// an asset in the LAST checked dir (level 6, counting the anchor's dir
// as level 1) is found, while an asset one level past it (level 7) is
// NOT.
func TestFindBundledAssetWalkUpBound(t *testing.T) {
	base := t.TempDir()
	// Anchor chain base/l1/.../l6/<exe>: the walk-up checks l6, l5,
	// l4, l3, l2, l1 (6 dirs) and never reaches base.
	anchor := filepath.Join(base, "l1", "l2", "l3", "l4", "l5", "l6", "coconut")
	if err := os.MkdirAll(filepath.Dir(anchor), 0o755); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, anchor)

	dev := []string{"build", "sidecar", "coconut-login"}

	// Level 6 (last checked dir): found.
	atBound := filepath.Join(base, "l1", "build", "sidecar", "coconut-login")
	mustWrite(t, atBound)
	got := FindBundledAsset(anchor, "", dev)
	want := atBound
	if abs, err := filepath.Abs(want); err == nil {
		want = abs
	}
	if got != want {
		t.Fatalf("FindBundledAsset = %q, want the level-6 asset %q", got, want)
	}

	// Level 7 (one past the bound): NOT found.
	if err := os.Remove(atBound); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(base, "build", "sidecar", "coconut-login"))
	if got := FindBundledAsset(anchor, "", dev); got != "" {
		t.Fatalf("FindBundledAsset = %q, want %q (asset 7 levels up must be out of reach)", got, "")
	}
}

// Neither the packaged sibling nor the walk-up matches: "".
func TestFindBundledAssetNothingMatches(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "coconut")
	mustWrite(t, exe)

	if got := FindBundledAsset(exe, "coconut-pi", []string{"build", "sidecar", "coconut-pi"}); got != "" {
		t.Fatalf("FindBundledAsset = %q, want %q", got, "")
	}
}

// packagedName == "" skips the packaged check entirely: a stray file
// next to the anchor must NOT be picked up when the dev path is absent.
func TestFindBundledAssetEmptyPackagedNameSkipsPackagedCheck(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "coconut")
	mustWrite(t, exe)
	mustWrite(t, filepath.Join(dir, "coconut-login")) // would match a packaged check

	if got := FindBundledAsset(exe, "", []string{"build", "sidecar", "coconut-login"}); got != "" {
		t.Fatalf("FindBundledAsset = %q, want %q (packaged check must be skipped)", got, "")
	}
}

// RegularFile: regular file yes, directory no, missing no.
func TestRegularFile(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "f")
	mustWrite(t, f)

	if !RegularFile(f) {
		t.Fatalf("RegularFile(%q) = false, want true", f)
	}
	if RegularFile(dir) {
		t.Fatalf("RegularFile(%q) = true, want false for a directory", dir)
	}
	if RegularFile(filepath.Join(dir, "missing")) {
		t.Fatalf("RegularFile of missing path = true, want false")
	}
}
