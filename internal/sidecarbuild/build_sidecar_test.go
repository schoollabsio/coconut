package sidecarbuild

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// piPackage is the npm name the sidecar is bundled from. Its version is pinned
// in pi-pkg/package.json + pi-pkg/package-lock.json, and the tests below check
// that scripts/build-sidecar.sh bundles exactly that version and never a
// node_modules tree left lying around on the build machine.
const piPackage = "@earendil-works/pi-coding-agent"

func repoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd() // go test runs with the package dir as cwd
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	return filepath.Dir(filepath.Dir(wd))
}

// pinnedVersion reads the version the committed pi-pkg manifest asks for, so
// the tests follow the repo's pin instead of hard-coding a version.
func pinnedVersion(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(repoRoot(t), "pi-pkg", "package.json"))
	if err != nil {
		t.Fatalf("read pi-pkg/package.json: %v", err)
	}
	var manifest struct {
		Dependencies map[string]string `json:"dependencies"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatalf("parse pi-pkg/package.json: %v", err)
	}
	version := manifest.Dependencies[piPackage]
	if version == "" {
		t.Fatalf("pi-pkg/package.json has no dependency on %s", piPackage)
	}
	return version
}

// staleVersion is a version deliberately different from the pin: the tree a
// developer would still be holding after a lockfile update.
func staleVersion(t *testing.T) string {
	t.Helper()
	pinned := pinnedVersion(t)
	if pinned != "0.84.2" {
		return "0.84.2"
	}
	return "9.9.9"
}

// newRepoRoot lays out a throwaway repo root: the build script under test, the
// helper/extension sources the script copies, a pi-pkg/ manifest + lockfile
// that pin the repo's version, and an empty node_modules/ (callers populate it
// with a stale tree to simulate what a build machine has lying around).
func newRepoRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()

	script, err := os.ReadFile(filepath.Join(repoRoot(t), "scripts", "build-sidecar.sh"))
	if err != nil {
		t.Fatalf("read scripts/build-sidecar.sh: %v", err)
	}
	writeFile(t, filepath.Join(root, "scripts", "build-sidecar.sh"), string(script), 0o755)

	writeFile(t, filepath.Join(root, "pi-login", "helper.ts"), "export default {}\n", 0o644)
	writeFile(t, filepath.Join(root, "pi-extension", "coconut.ts"), "export default {}\n", 0o644)

	manifest := map[string]any{
		"name":         "coconut-sidecar-deps",
		"version":      "1.0.0",
		"private":      true,
		"dependencies": map[string]string{piPackage: pinnedVersion(t)},
	}
	lock := map[string]any{
		"name":            "coconut-sidecar-deps",
		"lockfileVersion": 3,
		"requires":        true,
		"packages": map[string]any{
			"": map[string]any{
				"name":         "coconut-sidecar-deps",
				"dependencies": map[string]string{piPackage: pinnedVersion(t)},
			},
			"node_modules/" + piPackage: map[string]any{
				"resolved":  "https://registry.npmjs.org/" + piPackage + "/-/" + lastSegment(piPackage) + "-0.0.0.tgz",
				"integrity": "sha512-stub",
				"version":   pinnedVersion(t),
			},
		},
	}
	dir := filepath.Join(root, "pi-pkg")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir pi-pkg: %v", err)
	}
	writeFile(t, filepath.Join(dir, "package.json"), string(mustJSON(t, manifest)), 0o644)
	writeFile(t, filepath.Join(dir, "package-lock.json"), string(mustJSON(t, lock)), 0o644)

	return root
}

func lastSegment(name string) string {
	if i := strings.LastIndex(name, "/"); i >= 0 {
		return name[i+1:]
	}
	return name
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return raw
}

func writeFile(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

// writePackageDir lays out an installed pi package at the given directory,
// the way npm would: a manifest carrying the version, the bun entry the script
// compiles, and the dist assets it stages next to the binary.
func writePackageDir(t *testing.T, dir, version string) {
	t.Helper()
	writeFile(t, filepath.Join(dir, "package.json"), string(mustJSON(t, map[string]any{
		"name":    piPackage,
		"version": version,
	})), 0o644)
	for _, sub := range []string{
		"dist/bun",
		"dist/modes/interactive/theme",
		"dist/modes/interactive/assets",
		"dist/core/export-html",
	} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", sub, err)
		}
	}
	writeFile(t, filepath.Join(dir, "dist", "bun", "cli.js"), "// stub\n", 0o644)
	writeFile(t, filepath.Join(dir, "dist", "modes", "interactive", "theme", "default.json"), "{}\n", 0o644)
	writeFile(t, filepath.Join(dir, "dist", "core", "export-html", "style.css"), "/* stub */\n", 0o644)
	writeFile(t, filepath.Join(dir, "README.md"), "# stub\n", 0o644)
}

// writeInstalledTree populates pi-pkg/node_modules with a package that claims
// the given version: what a build machine has lying around.
func writeInstalledTree(t *testing.T, root, version string) {
	t.Helper()
	writePackageDir(t, filepath.Join(root, "pi-pkg", "node_modules", piPackage), version)
}

type result struct {
	output   string
	exitCode int
}

// runScript runs scripts/build-sidecar.sh from the throwaway root, with stub
// npm/bun first on PATH. npmMode decides what the stub npm does with `npm ci`:
// "replace" wipes node_modules and installs the pinned version (what a real
// `npm ci` does), "noop" leaves whatever tree is there alone.
func runScript(t *testing.T, root, npmMode string, args ...string) result {
	t.Helper()
	bin := t.TempDir()
	calls := filepath.Join(root, "stub-calls.log")

	writeFile(t, filepath.Join(bin, "npm"), `#!/usr/bin/env bash
printf 'npm %s\n' "$*" >> "$STUB_CALL_LOG"
[[ "$1" == "ci" ]] || exit 0
pkg_dir="$STUB_ROOT/pi-pkg"
if [[ "$STUB_NPM_MODE" == "replace" ]]; then
  rm -rf "$pkg_dir/node_modules"
  target="$pkg_dir/node_modules/`+piPackage+`"
  mkdir -p "$target/dist/bun" "$target/dist/modes/interactive/theme" \
    "$target/dist/modes/interactive/assets" "$target/dist/core/export-html"
  printf '{"name":"%s","version":"%s"}\n' "`+piPackage+`" "$STUB_PI_VERSION" > "$target/package.json"
  printf '// stub\n' > "$target/dist/bun/cli.js"
  printf '# stub\n' > "$target/README.md"
fi
exit 0
`, 0o755)

	writeFile(t, filepath.Join(bin, "bun"), `#!/usr/bin/env bash
printf 'bun %s\n' "$*" >> "$STUB_CALL_LOG"
out=""
prev=""
for arg in "$@"; do
  if [[ "$prev" == "--outfile" ]]; then out="$arg"; fi
  prev="$arg"
done
if [[ -n "$out" ]]; then
  mkdir -p "$(dirname "$out")"
  printf 'stub-binary\n' > "$out"
fi
exit 0
`, 0o755)

	cmd := exec.Command("bash", append([]string{filepath.Join(root, "scripts", "build-sidecar.sh")}, args...)...)
	cmd.Dir = root
	env := append(os.Environ(),
		"PATH="+bin+string(os.PathListSeparator)+os.Getenv("PATH"),
		"STUB_CALL_LOG="+calls,
		"STUB_NPM_MODE="+npmMode,
		"STUB_PI_VERSION="+pinnedVersion(t),
		"STUB_ROOT="+root,
	)
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	code := 0
	if err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			code = exit.ExitCode()
		} else {
			t.Fatalf("run build-sidecar.sh: %v", err)
		}
	}
	return result{output: string(out), exitCode: code}
}

// The regression the review asked for: a stale pi-pkg/node_modules tree (a
// leftover 0.84.2 tree on a machine that has since pinned 1.12.0) must never
// be bundled. The script has to re-materialize the locked tree on every build
// rather than trusting whatever is already installed.
func TestStalePiTreeIsReplacedOnEveryBuild(t *testing.T) {
	root := newRepoRoot(t)
	pinned := pinnedVersion(t)
	stale := staleVersion(t)
	writeInstalledTree(t, root, stale)

	got := runScript(t, root, "replace")
	if got.exitCode != 0 {
		t.Fatalf("build-sidecar.sh failed (exit %d):\n%s", got.exitCode, got.output)
	}

	log := readFile(t, filepath.Join(root, "stub-calls.log"))
	if !strings.Contains(log, "npm ci") {
		t.Fatalf("npm ci was not run against an existing tree; calls:\n%s", log)
	}
	if !strings.Contains(got.output, "bundling pi "+pinned) {
		t.Fatalf("build did not report bundling the pinned version %s; output:\n%s", pinned, got.output)
	}
	if strings.Contains(got.output, stale) {
		t.Fatalf("build reported the stale version %s; output:\n%s", stale, got.output)
	}

	staged := readJSONField(t, filepath.Join(root, "build", "sidecar", "package.json"), "version")
	if staged != pinned {
		t.Fatalf("staged sidecar package.json version = %q, want the pinned %q", staged, pinned)
	}
	installed := readJSONField(t, filepath.Join(root, "pi-pkg", "node_modules", piPackage, "package.json"), "version")
	if installed != pinned {
		t.Fatalf("pi-pkg/node_modules version = %q, want the pinned %q", installed, pinned)
	}
}

// A tree that npm ci did not rebuild from the lockfile must stop the build
// instead of being bundled: the version check on the default path is the last
// line of defence against an unpinned sidecar.
func TestPiTreeThatDoesNotMatchTheLockfileFails(t *testing.T) {
	root := newRepoRoot(t)
	pinned := pinnedVersion(t)
	stale := staleVersion(t)
	writeInstalledTree(t, root, stale)

	got := runScript(t, root, "noop") // the install leaves the stale tree alone
	if got.exitCode == 0 {
		t.Fatalf("build succeeded with a tree that does not match the lockfile; output:\n%s", got.output)
	}
	if !strings.Contains(got.output, stale) || !strings.Contains(got.output, pinned) {
		t.Fatalf("failure did not name both versions (%s vs %s); output:\n%s", stale, pinned, got.output)
	}
	if !strings.Contains(got.output, "refusing to bundle") {
		t.Fatalf("failure did not explain that an unpinned tree is refused; output:\n%s", got.output)
	}
}

// The explicit positional override is for testing another version, so it is
// used exactly as given: no install runs and the tree is not replaced.
func TestExplicitOverrideIsUsedAsGiven(t *testing.T) {
	root := newRepoRoot(t)
	stale := staleVersion(t)
	other := filepath.Join(root, "elsewhere", "pi")
	writePackageDir(t, other, stale)

	got := runScript(t, root, "replace", other)
	if got.exitCode != 0 {
		t.Fatalf("build-sidecar.sh failed (exit %d):\n%s", got.exitCode, got.output)
	}
	if log := readFile(t, filepath.Join(root, "stub-calls.log")); strings.Contains(log, "npm ci") {
		t.Fatalf("npm ci ran even though an explicit override was given; calls:\n%s", log)
	}
	if !strings.Contains(got.output, "bundling pi "+stale) {
		t.Fatalf("build did not report bundling %s from the override; output:\n%s", stale, got.output)
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return string(raw)
}

func readJSONField(t *testing.T, path, field string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}
	value, _ := doc[field].(string)
	return value
}
