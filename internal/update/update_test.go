package update

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jedisct1/go-minisign"
	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// testKey builds a minisign Ed25519 keypair fixture (a test-only key,
// never the production one — #101 owns that constant). The public key
// text is what DecodePublicKey consumes; sign() produces the .minisig
// content for a file.
func testKey(t *testing.T, label string) (pubText string, sign func(file string) []byte) {
	t.Helper()
	seed := sha256.Sum256([]byte("coconut-test-key:" + label))
	ed := ed25519.NewKeyFromSeed(seed[:])
	pub := ed.Public().(ed25519.PublicKey)
	keyID := pub[:8]

	var pubBin []byte
	pubBin = append(pubBin, 'E', 'd')
	pubBin = append(pubBin, keyID...)
	pubBin = append(pubBin, pub...)
	pubText = "untrusted comment: coconut test key\n" + base64.StdEncoding.EncodeToString(pubBin)

	var skBin [158]byte
	copy(skBin[0:2], "Ed")         // signature algorithm
	copy(skBin[2:4], []byte{0, 0}) // KDF: unencrypted
	copy(skBin[4:6], "B2")         // checksum algorithm (unchecked for unencrypted Ed25519)
	copy(skBin[54:62], keyID)
	copy(skBin[62:126], ed) // ed25519.PrivateKey = seed || public key
	sk, err := minisign.NewPrivateKey(base64.StdEncoding.EncodeToString(skBin[:]))
	if err != nil {
		t.Fatalf("build test secret key: %v", err)
	}
	return pubText, func(file string) []byte {
		sig, err := sk.SignFile(file, minisign.SignOptions{})
		if err != nil {
			t.Fatalf("sign fixture file: %v", err)
		}
		return sig.Encode()
	}
}

// buildReleaseZip produces a well-formed release zip: coconut.app at the
// root with an executable Contents/MacOS/coconut.
func buildReleaseZip(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	add := func(name string, mode fs.FileMode, body string) {
		h := &zip.FileHeader{Name: name, Method: zip.Deflate}
		h.SetMode(mode)
		fw, err := w.CreateHeader(h)
		if err != nil {
			t.Fatalf("zip create %s: %v", name, err)
		}
		if _, err := fw.Write([]byte(body)); err != nil {
			t.Fatalf("zip write %s: %v", name, err)
		}
	}
	add("coconut.app/", 0o755|fs.ModeDir, "")
	add("coconut.app/Contents/", 0o755|fs.ModeDir, "")
	add("coconut.app/Contents/MacOS/", 0o755|fs.ModeDir, "")
	add("coconut.app/Contents/MacOS/coconut", 0o755, "#!/bin/sh\nexit 0\n")
	add("coconut.app/Contents/Info.plist", 0o644, "<plist/>")
	if err := w.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

// buildZipRaw builds an arbitrary zip from name → (mode, body) entries.
func buildZipRaw(entries map[string]string) []byte {
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for name, body := range entries {
		h := &zip.FileHeader{Name: name, Method: zip.Deflate}
		h.SetMode(0o644)
		fw, _ := w.CreateHeader(h)
		fw.Write([]byte(body))
	}
	w.Close()
	return buf.Bytes()
}

type releaseServer struct {
	server *httptest.Server
	hits   atomic.Int64
}

// newReleaseServer serves a well-formed release: tag, a single .zip and
// its signature under the given extension. Handlers are customizable
// via the returned hooks so failure modes can be scripted.
type releaseHooks struct {
	status     int    // status for the API endpoint (0 → 200)
	apiBody    string // raw API body ("" → well-formed JSON)
	zipStatus  int    // status for the zip download (0 → 200)
	zipBody    []byte // zip bytes (nil → the well-formed release zip)
	sigStatus  int    // status for the signature download (0 → 200)
	sigBody    []byte // signature bytes (nil → valid signature)
	serveZips  bool   // serve the asset download paths at all
	noZipAsset bool   // omit the .zip asset from the JSON
	multiZip   bool   // add a second .zip asset
	noSigAsset bool   // omit the signature asset from the JSON
	tag        string // tag_name override
	devTag     bool   // tag_name = "dev-unknown" (unparseable)
}

func newReleaseServer(t *testing.T, tag string, zipBytes, sigBytes []byte, sigExt string) (*releaseServer, *releaseHooks) {
	t.Helper()
	hooks := &releaseHooks{}
	rs := &releaseServer{}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		rs.hits.Add(1)
		switch r.URL.Path {
		case "/latest":
			if hooks.status != 0 {
				w.WriteHeader(hooks.status)
				return
			}
			if hooks.apiBody != "" {
				fmt.Fprint(w, hooks.apiBody)
				return
			}
			assets := make([]map[string]string, 0, 3)
			zipName := "coconut.zip"
			if !hooks.noZipAsset {
				assets = append(assets, map[string]string{
					"name": zipName, "browser_download_url": rs.server.URL + "/coconut.zip",
				})
				if !hooks.noSigAsset {
					assets = append(assets, map[string]string{
						"name": zipName + sigExt, "browser_download_url": rs.server.URL + "/coconut.zip" + sigExt,
					})
				}
			}
			if hooks.multiZip {
				assets = append(assets, map[string]string{
					"name": "other.zip", "browser_download_url": rs.server.URL + "/other.zip",
				})
			}
			tagName := tag
			if hooks.tag != "" {
				tagName = hooks.tag
			}
			if hooks.devTag {
				tagName = "dev-unknown"
			}
			body, _ := json.Marshal(map[string]any{
				"tag_name": tagName,
				"body":     "release notes",
				"html_url": rs.server.URL + "/releases/tag/" + tagName,
				"assets":   assets,
			})
			w.Write(body)
		case "/coconut.zip":
			if hooks.zipStatus != 0 {
				w.WriteHeader(hooks.zipStatus)
				return
			}
			body := zipBytes
			if hooks.zipBody != nil {
				body = hooks.zipBody
			}
			w.Write(body)
		case "/coconut.zip.minisig", "/coconut.zip.minisig2":
			if hooks.sigStatus != 0 {
				w.WriteHeader(hooks.sigStatus)
				return
			}
			body := sigBytes
			if hooks.sigBody != nil {
				body = hooks.sigBody
			}
			w.Write(body)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
	rs.server = httptest.NewServer(mux)
	t.Cleanup(rs.server.Close)
	// Default asset bodies (resolved lazily so hooks see the URL).
	if hooks.sigBody == nil && sigBytes != nil {
		hooks.sigBody = sigBytes
	}
	return rs, hooks
}

func (rs *releaseServer) apiURL() string { return rs.server.URL + "/latest" }

// packagedLayout creates <root>/coconut.app with a sentinel binary and
// returns the executable path inside it (the os.Executable stand-in).
func packagedLayout(t *testing.T, root, bundleBase string) string {
	t.Helper()
	bundle := filepath.Join(root, bundleBase)
	bin := filepath.Join(bundle, "Contents", "MacOS", "coconut")
	if err := os.MkdirAll(filepath.Dir(bin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(bundle, "SENTINEL")
	if err := os.WriteFile(sentinel, []byte("original"), 0o644); err != nil {
		t.Fatal(err)
	}
	return bin
}

func readSentinel(t *testing.T, root, bundleBase string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(root, bundleBase, "SENTINEL"))
	if err != nil {
		t.Fatalf("sentinel gone: %v", err)
	}
	return string(b)
}

// ---------------------------------------------------------------------------
// Version parsing
// ---------------------------------------------------------------------------

func TestParseVersion(t *testing.T) {
	ok := []string{"0.2.0", "v0.2.0", "0.2.0-rc.1", "v1.0.0+build.7", "10.0.0"}
	for _, v := range ok {
		sv, isOK := parseVersion(v)
		if !isOK {
			t.Errorf("parseVersion(%q) = not ok, want ok", v)
			continue
		}
		if sv.String() == "" {
			t.Errorf("parseVersion(%q) produced empty version", v)
		}
	}
	// Dev stamps and unparseable values must NOT parse.
	notOK := []string{"dev", "dev-unknown", "6e88d6b-dev", "", "   ", "v", "0.2", "1.2.3.4", "not-a-version"}
	for _, v := range notOK {
		if sv, isOK := parseVersion(v); isOK {
			t.Errorf("parseVersion(%q) = %v, want not ok", v, sv)
		}
	}
}

func TestVersionCompareStrict(t *testing.T) {
	// Strict semver ordering used by Check: latest must be strictly
	// greater; prereleases of the same version are NOT greater.
	cases := []struct {
		current, latest string
		want            bool // available
	}{
		{"v0.1.0", "v0.2.0", true},
		{"v0.2.0", "v0.2.0", false},
		{"v0.2.0", "v0.1.0", false},
		{"v0.2.0", "0.3.0-rc.1", true},
		{"v0.2.0", "0.2.0-rc.1", false},
		{"0.1.0", "v0.1.1", true},
	}
	for _, c := range cases {
		cur, ok1 := parseVersion(c.current)
		lat, ok2 := parseVersion(c.latest)
		if !ok1 || !ok2 {
			t.Fatalf("parse failure for %q/%q", c.current, c.latest)
		}
		if got := lat.GreaterThan(cur); got != c.want {
			t.Errorf("latest %q > current %q = %v, want %v", c.latest, c.current, got, c.want)
		}
	}
}

// ---------------------------------------------------------------------------
// Check: happy path + cache discipline
// ---------------------------------------------------------------------------

func setupCheck(t *testing.T, configDir, current string) CheckConfig {
	t.Helper()
	return CheckConfig{CurrentVersion: current, ConfigDir: configDir}
}

func TestCheckSuccessCachesResult(t *testing.T) {
	zipBytes := buildReleaseZip(t)
	rs, _ := newReleaseServer(t, "v0.2.0", zipBytes, []byte("sig"), ".minisig2")

	dir := t.TempDir()
	cfg := setupCheck(t, dir, "v0.1.0")
	cfg.APIURL = rs.apiURL()
	cfg.HTTPClient = rs.server.Client()

	result, err := Check(context.Background(), cfg)
	if err != nil {
		t.Fatalf("Check returned error: %v", err)
	}
	if !result.Available {
		t.Errorf("available = false, want true (%+v)", result)
	}
	if result.CurrentVersion != "v0.1.0" || result.LatestVersion != "v0.2.0" {
		t.Errorf("versions = %q/%q, want v0.1.0/v0.2.0", result.CurrentVersion, result.LatestVersion)
	}
	if result.ReleaseURL == "" || result.Notes != "release notes" {
		t.Errorf("result = %+v, want releaseUrl + notes", result)
	}
	if rs.hits.Load() != 1 {
		t.Errorf("server hits = %d, want 1", rs.hits.Load())
	}
	if result.Error != "" {
		t.Errorf("error = %q, want empty", result.Error)
	}

	// Cache written, mode 0600 (pinned: same PID-suffixed pattern as
	// core.saveState), round-trips to the same result.
	info, err := os.Stat(cachePath(dir))
	if err != nil {
		t.Fatalf("cache file missing: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Errorf("cache mode = %o, want 600", perm)
	}
	entry, err := loadCache(dir)
	if err != nil {
		t.Fatalf("loadCache: %v", err)
	}
	if entry.Result != result {
		t.Errorf("cache round-trip mismatch:\n got %+v\nwant %+v", entry.Result, result)
	}

	// Fresh cache → served silently, zero extra network, and the
	// cache-served-ness is surfaced (routing suppresses the event on it).
	hitsBefore := rs.hits.Load()
	cachedOut, err := CheckWithMeta(context.Background(), cfg)
	if err != nil || cachedOut.Result != result {
		t.Fatalf("cached check = %+v, %v; want %+v, nil", cachedOut.Result, err, result)
	}
	if !cachedOut.ServedFromCache {
		t.Error("cached check did not report ServedFromCache")
	}
	if rs.hits.Load() != hitsBefore {
		t.Errorf("cache-served check hit the network (%d → %d)", hitsBefore, rs.hits.Load())
	}

	// A fresh (non-cached) check reports ServedFromCache=false.
	freshOut, err := CheckWithMeta(context.Background(), CheckConfig{
		CurrentVersion: "v0.1.0", ConfigDir: dir, Force: true, APIURL: rs.apiURL(), HTTPClient: rs.server.Client(),
	})
	if err != nil || freshOut.ServedFromCache {
		t.Errorf("forced check ServedFromCache = %v, want false", freshOut.ServedFromCache)
	}

	// Force → refetch regardless of freshness.
	forcedBefore := rs.hits.Load()
	if _, err := Check(context.Background(), CheckConfig{
		CurrentVersion: "v0.1.0", ConfigDir: dir, Force: true, APIURL: rs.apiURL(), HTTPClient: rs.server.Client(),
	}); err != nil {
		t.Fatal(err)
	}
	if rs.hits.Load() != forcedBefore+1 {
		t.Errorf("forced check did not refetch (hits %d → %d)", forcedBefore, rs.hits.Load())
	}
}

func TestCheckCacheStaleOrVersionMismatchRefetches(t *testing.T) {
	zipBytes := buildReleaseZip(t)
	rs, _ := newReleaseServer(t, "v0.2.0", zipBytes, []byte("sig"), ".minisig")
	dir := t.TempDir()

	// Stale (< TTL broken): 25h old.
	stale := cacheEntry{
		CheckedAt:      time.Now().Add(-25 * time.Hour).Unix(),
		CurrentVersion: "v0.1.0",
		Result:         protocol.UpdateCheckResult{Available: true, CurrentVersion: "v0.1.0", LatestVersion: "v0.2.0"},
	}
	if err := saveCache(dir, stale); err != nil {
		t.Fatal(err)
	}
	cfg := setupCheck(t, dir, "v0.1.0")
	cfg.APIURL = rs.apiURL()
	cfg.HTTPClient = rs.server.Client()
	hitsBefore := rs.hits.Load()
	result, _ := Check(context.Background(), cfg)
	if !result.Available || rs.hits.Load() == hitsBefore {
		t.Errorf("stale cache not refetched (hits %d → %d, result %+v)", hitsBefore, rs.hits.Load(), result)
	}

	// Fresh but version-mismatched: refetch.
	fresh := cacheEntry{
		CheckedAt:      time.Now().Unix(),
		CurrentVersion: "v0.0.9", // app was upgraded; stale verdict must not be served
		Result:         protocol.UpdateCheckResult{Available: false, CurrentVersion: "v0.0.9"},
	}
	if err := saveCache(dir, fresh); err != nil {
		t.Fatal(err)
	}
	hitsBefore = rs.hits.Load()
	result, _ = Check(context.Background(), cfg)
	if rs.hits.Load() == hitsBefore {
		t.Errorf("version-mismatched cache not refetched (hits %d → %d, result %+v)", hitsBefore, rs.hits.Load(), result)
	}
	if result.Error != "" || !result.Available {
		t.Errorf("result = %+v, want fresh available verdict", result)
	}
}

func TestCheckFailuresAreSilent(t *testing.T) {
	zipBytes := buildReleaseZip(t)

	cases := []struct {
		name  string
		tag   string
		hooks func(*releaseHooks)
	}{
		{"404", "v0.2.0", func(h *releaseHooks) { h.status = http.StatusNotFound }},
		{"malformed json", "v0.2.0", func(h *releaseHooks) { h.apiBody = "{not json" }},
		{"no zip asset", "v0.2.0", func(h *releaseHooks) { h.noZipAsset = true }},
		{"two zip assets", "v0.2.0", func(h *releaseHooks) { h.multiZip = true }},
		{"no signature asset", "v0.2.0", func(h *releaseHooks) { h.noSigAsset = true }},
		{"dev tag", "", func(h *releaseHooks) { h.devTag = true }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rs, hooks := newReleaseServer(t, tc.tag, zipBytes, []byte("sig"), ".minisig")
			tc.hooks(hooks)
			dir := t.TempDir()
			cfg := setupCheck(t, dir, "v0.1.0")
			cfg.APIURL = rs.apiURL()
			cfg.HTTPClient = rs.server.Client()

			result, err := Check(context.Background(), cfg)
			if err != nil {
				t.Fatalf("Check returned error: %v", err)
			}
			if result.Available || result.Error != CodeCheckFailed {
				t.Errorf("result = %+v, want available:false error:check_failed", result)
			}
			if result.CurrentVersion != "v0.1.0" {
				t.Errorf("currentVersion = %q", result.CurrentVersion)
			}
			// No cache write on failure.
			if _, err := os.Stat(cachePath(dir)); !os.IsNotExist(err) {
				t.Errorf("cache written on failed check (stat err = %v)", err)
			}
		})
	}
}

func TestCheckFailedRefreshRetainsPriorCache(t *testing.T) {
	zipBytes := buildReleaseZip(t)
	rs, hooks := newReleaseServer(t, "v0.2.0", zipBytes, []byte("sig"), ".minisig")
	dir := t.TempDir()
	prior := cacheEntry{
		CheckedAt:      time.Now().Add(-25 * time.Hour).Unix(), // stale → forces refresh
		CurrentVersion: "v0.1.0",
		Result:         protocol.UpdateCheckResult{Available: true, CurrentVersion: "v0.1.0", LatestVersion: "v0.2.0", ReleaseURL: "https://example/r"},
	}
	if err := saveCache(dir, prior); err != nil {
		t.Fatal(err)
	}
	before, _ := os.ReadFile(cachePath(dir))

	hooks.status = http.StatusInternalServerError // refresh fails
	cfg := setupCheck(t, dir, "v0.1.0")
	cfg.APIURL = rs.apiURL()
	cfg.HTTPClient = rs.server.Client()
	result, err := Check(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if result.Available || result.Error != CodeCheckFailed {
		t.Errorf("result = %+v, want silent check_failed", result)
	}
	after, _ := os.ReadFile(cachePath(dir))
	if !bytes.Equal(before, after) {
		t.Error("failed refresh modified the cache file")
	}
}

func TestCheckDevVersionIsANoOp(t *testing.T) {
	rs, _ := newReleaseServer(t, "v0.2.0", buildReleaseZip(t), []byte("sig"), ".minisig")
	for _, dev := range []string{"dev", "6e88d6b-dev", "dev-unknown"} {
		dir := t.TempDir()
		cfg := setupCheck(t, dir, dev)
		cfg.APIURL = rs.apiURL()
		cfg.HTTPClient = rs.server.Client()
		result, err := Check(context.Background(), cfg)
		if err != nil {
			t.Fatal(err)
		}
		if result.Available || result.Error != ErrNotRelease {
			t.Errorf("dev stamp %q: result = %+v, want available:false error:%q", dev, result, ErrNotRelease)
		}
		if _, err := os.Stat(cachePath(dir)); !os.IsNotExist(err) {
			t.Errorf("dev stamp %q: cache written", dev)
		}
	}
	if rs.hits.Load() != 0 {
		t.Errorf("dev stamp hit the network %d times, want 0", rs.hits.Load())
	}
}

func TestCheckEqualOrOlderVersionIsNotAvailable(t *testing.T) {
	// latest == current (equal) and latest < current (older) are
	// successful, error-free verdicts with available:false — the event
	// suppression for them is the engine's job (internal/core: it emits
	// only for a fresh strictly-newer verdict).
	rs, _ := newReleaseServer(t, "v0.2.0", buildReleaseZip(t), []byte("sig"), ".minisig")
	for _, current := range []string{"v0.2.0", "v0.3.0"} {
		dir := t.TempDir()
		cfg := setupCheck(t, dir, current)
		cfg.APIURL = rs.apiURL()
		cfg.HTTPClient = rs.server.Client()

		hitsBefore := rs.hits.Load()
		result, err := Check(context.Background(), cfg)
		if err != nil {
			t.Fatalf("current %q: Check returned error: %v", current, err)
		}
		if result.Available {
			t.Errorf("current %q: available = true, want false", current)
		}
		if result.Error != "" {
			t.Errorf("current %q: error = %q, want empty (equal/older is a successful verdict)", current, result.Error)
		}
		if result.CurrentVersion != current || result.LatestVersion != "v0.2.0" {
			t.Errorf("current %q: versions = %q/%q, want %q/v0.2.0", current, result.CurrentVersion, result.LatestVersion, current)
		}
		if rs.hits.Load() != hitsBefore+1 {
			t.Errorf("current %q: expected exactly one fetch (hits %d → %d)", current, hitsBefore, rs.hits.Load())
		}
		// A parseable release is cached even when not available.
		entry, err := loadCache(dir)
		if err != nil {
			t.Fatalf("current %q: loadCache: %v", current, err)
		}
		if entry.Result != result {
			t.Errorf("current %q: cache round-trip mismatch:\n got %+v\nwant %+v", current, entry.Result, result)
		}
	}
}

// ---------------------------------------------------------------------------
// Cache round-trip
// ---------------------------------------------------------------------------

func TestCacheRoundTripAndModes(t *testing.T) {
	dir := t.TempDir()
	entry := cacheEntry{
		CheckedAt:      time.Now().Unix(),
		CurrentVersion: "v1.2.3",
		Result:         protocol.UpdateCheckResult{Available: true, CurrentVersion: "v1.2.3", LatestVersion: "v1.3.0", ReleaseURL: "https://x/y", Notes: "n"},
	}
	if err := saveCache(dir, entry); err != nil {
		t.Fatal(err)
	}
	got, err := loadCache(dir)
	if err != nil {
		t.Fatal(err)
	}
	if *got != entry {
		t.Errorf("round-trip mismatch:\n got %+v\nwant %+v", *got, entry)
	}
	// No leftover tmp files.
	matches, _ := filepath.Glob(filepath.Join(dir, ".*.tmp"))
	if len(matches) != 0 {
		t.Errorf("tmp files left behind: %v", matches)
	}
	// Corrupt cache → error (callers treat as no cache).
	if err := os.WriteFile(cachePath(dir), []byte("not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadCache(dir); err == nil {
		t.Error("corrupt cache accepted")
	}
	if err := os.WriteFile(cachePath(dir), []byte(`{"result":{"available":true}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadCache(dir); err == nil {
		t.Error("cache without checkedAt accepted")
	}
}

// ---------------------------------------------------------------------------
// Install: target resolution
// ---------------------------------------------------------------------------

func TestResolveTargetApp(t *testing.T) {
	root := t.TempDir()
	t.Run("dev run layout → unsupported_build", func(t *testing.T) {
		exe := filepath.Join(root, "build", "bin", "coconut")
		_, err := resolveTargetApp(exe)
		if ErrorCode(err) != CodeUnsupportedBuild {
			t.Errorf("code = %v, want %s", err, CodeUnsupportedBuild)
		}
	})
	t.Run("packaged layout → target .app", func(t *testing.T) {
		appRoot := filepath.Join(root, "Applications")
		exe := packagedLayout(t, appRoot, "coconut.app")
		target, err := resolveTargetApp(exe)
		if err != nil {
			t.Fatal(err)
		}
		if want := filepath.Join(appRoot, "coconut.app"); target != want {
			t.Errorf("target = %q, want %q", target, want)
		}
	})
	t.Run(".dev.app bundle → unsupported_build", func(t *testing.T) {
		appRoot := filepath.Join(root, "devbin")
		exe := packagedLayout(t, appRoot, "coconut.dev.app")
		_, err := resolveTargetApp(exe)
		if ErrorCode(err) != CodeUnsupportedBuild {
			t.Errorf("code = %v, want %s", err, CodeUnsupportedBuild)
		}
	})
}

// ---------------------------------------------------------------------------
// Install: verification against scripted fixtures
// ---------------------------------------------------------------------------

func TestVerifyArtifact(t *testing.T) {
	dir := t.TempDir()
	zipPath := filepath.Join(dir, "coconut.zip")
	if err := os.WriteFile(zipPath, buildReleaseZip(t), 0o644); err != nil {
		t.Fatal(err)
	}
	pub, sign := testKey(t, "verify")
	sigPath := filepath.Join(dir, "coconut.zip.minisig")
	if err := os.WriteFile(sigPath, sign(zipPath), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := verifyArtifact(zipPath, sigPath, []string{pub}); err != nil {
		t.Errorf("valid fixture failed verification: %v", err)
	}

	// Tampered zip → verification_failed.
	tampered := append([]byte(nil), buildReleaseZip(t)...)
	tampered[len(tampered)-1] ^= 0xff
	tamperPath := filepath.Join(dir, "tampered.zip")
	if err := os.WriteFile(tamperPath, tampered, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := verifyArtifact(tamperPath, sigPath, []string{pub}); ErrorCode(err) != CodeVerificationFailed {
		t.Errorf("tampered zip: code = %v, want %s", err, CodeVerificationFailed)
	}

	// Wrong key → verification_failed.
	wrongPub, _ := testKey(t, "verify-other")
	if err := verifyArtifact(zipPath, sigPath, []string{wrongPub}); ErrorCode(err) != CodeVerificationFailed {
		t.Errorf("wrong key: code = %v, want %s", err, CodeVerificationFailed)
	}

	// Garbage public key → verification_failed.
	if err := verifyArtifact(zipPath, sigPath, []string{"not a key"}); ErrorCode(err) != CodeVerificationFailed {
		t.Errorf("garbage key: code = %v, want %s", err, CodeVerificationFailed)
	}
}

// TestVerifyArtifactKeyList covers the multi-key (rotation, #154) shape:
// any-match acceptance plus the fail-closed edges. All keys here are
// minted fixture keys — never the production one.
func TestVerifyArtifactKeyList(t *testing.T) {
	dir := t.TempDir()
	zipPath := filepath.Join(dir, "coconut.zip")
	if err := os.WriteFile(zipPath, buildReleaseZip(t), 0o644); err != nil {
		t.Fatal(err)
	}

	key1, _ := testKey(t, "list-key1")
	key2, sign2 := testKey(t, "list-key2")
	_, sign3 := testKey(t, "list-key3")

	sig2Path := filepath.Join(dir, "by-key2.minisig")
	if err := os.WriteFile(sig2Path, sign2(zipPath), 0o644); err != nil {
		t.Fatal(err)
	}
	sig3Path := filepath.Join(dir, "by-key3.minisig")
	if err := os.WriteFile(sig3Path, sign3(zipPath), 0o644); err != nil {
		t.Fatal(err)
	}

	// Signed by key2 → verifies against [key1, key2] (any-match).
	if err := verifyArtifact(zipPath, sig2Path, []string{key1, key2}); err != nil {
		t.Errorf("second-key signature failed verification: %v", err)
	}

	// Signed by unknown key3 → verification_failed against [key1, key2].
	if err := verifyArtifact(zipPath, sig3Path, []string{key1, key2}); ErrorCode(err) != CodeVerificationFailed {
		t.Errorf("unknown-key signature: code = %v, want %s", err, CodeVerificationFailed)
	}

	// Empty list → verification_failed (never succeed without keys).
	if err := verifyArtifact(zipPath, sig2Path, nil); ErrorCode(err) != CodeVerificationFailed {
		t.Errorf("empty list: code = %v, want %s", err, CodeVerificationFailed)
	}
	if err := verifyArtifact(zipPath, sig2Path, []string{}); ErrorCode(err) != CodeVerificationFailed {
		t.Errorf("empty list literal: code = %v, want %s", err, CodeVerificationFailed)
	}

	// Undecodable entry mixed with a valid one → verification_failed
	// (fail closed, NOT skip-and-verify against the rest): key3 signs,
	// but the list must fail because "not a key" cannot be decoded.
	if err := verifyArtifact(zipPath, sig3Path, []string{"not a key", key1}); ErrorCode(err) != CodeVerificationFailed {
		t.Errorf("undecodable entry mixed in: code = %v, want %s", err, CodeVerificationFailed)
	}
	// ...and a valid signature must NOT rescue a list with a bad entry.
	if err := verifyArtifact(zipPath, sig2Path, []string{"not a key", key2}); ErrorCode(err) != CodeVerificationFailed {
		t.Errorf("bad entry before valid key: code = %v, want %s", err, CodeVerificationFailed)
	}

	// Empty/whitespace entry → verification_failed.
	if err := verifyArtifact(zipPath, sig2Path, []string{"", key2}); ErrorCode(err) != CodeVerificationFailed {
		t.Errorf("empty entry: code = %v, want %s", err, CodeVerificationFailed)
	}
	if err := verifyArtifact(zipPath, sig2Path, []string{key2, "   \t "}); ErrorCode(err) != CodeVerificationFailed {
		t.Errorf("whitespace entry: code = %v, want %s", err, CodeVerificationFailed)
	}
}

// ---------------------------------------------------------------------------
// Install: failure at every step leaves the target untouched
// ---------------------------------------------------------------------------

type installEnv struct {
	root     string
	exe      string
	cfg      InstallConfig
	rs       *releaseServer
	hooks    *releaseHooks
	spawnArg *spawnCall
}

type spawnCall struct {
	pid          int
	targetApp    string
	stagedBundle string
	configDir    string
}

func newInstallEnv(t *testing.T, tag string, sigExt string, mutate func(*releaseHooks, func([]byte) []byte), bundleBase string) *installEnv {
	t.Helper()
	zipBytes := buildReleaseZip(t)
	pub, sign := testKey(t, "install-"+tag+bundleBase)
	// signAny signs arbitrary bytes (minisign signs files on disk) so
	// failure fixtures can serve mutated-but-validly-signed zips.
	signAny := func(b []byte) []byte {
		tmp := filepath.Join(t.TempDir(), "coconut.zip")
		if err := os.WriteFile(tmp, b, 0o644); err != nil {
			t.Fatal(err)
		}
		return sign(tmp)
	}
	sigBytes := signAny(zipBytes)
	rs, hooks := newReleaseServer(t, tag, zipBytes, sigBytes, sigExt)
	if mutate != nil {
		mutate(hooks, signAny)
	}
	root := t.TempDir()
	exe := packagedLayout(t, root, bundleBase)
	cfgDir := t.TempDir()
	env := &installEnv{root: root, exe: exe, rs: rs, hooks: hooks}
	env.cfg = InstallConfig{
		CurrentVersion: "v0.1.0",
		ConfigDir:      cfgDir,
		Executable:     exe,
		PublicKeys:     []string{pub},
		APIURL:         rs.apiURL(),
		HTTPClient:     rs.server.Client(),
		SpawnHelper: func(pid int, targetApp, stagedBundle, configDir string) error {
			env.spawnArg = &spawnCall{pid, targetApp, stagedBundle, configDir}
			return nil
		},
	}
	return env
}

func runInstall(t *testing.T, env *installEnv) (protocol.UpdateInstallResult, error) {
	t.Helper()
	return Install(context.Background(), env.cfg)
}

func TestInstallNotPackaged(t *testing.T) {
	env := newInstallEnv(t, "v0.2.0", ".minisig", nil, "coconut.app")
	exe := filepath.Join(t.TempDir(), "build", "bin", "coconut")
	env.cfg.Executable = exe
	_, err := runInstall(t, env)
	if ErrorCode(err) != CodeUnsupportedBuild {
		t.Errorf("code = %v, want %s", err, CodeUnsupportedBuild)
	}
	if env.spawnArg != nil {
		t.Error("helper spawned on unsupported_build")
	}
}

func TestInstallUnsupportedDevBundle(t *testing.T) {
	env := newInstallEnv(t, "v0.2.0", ".minisig", nil, "coconut.dev.app")
	_, err := runInstall(t, env)
	if ErrorCode(err) != CodeUnsupportedBuild {
		t.Errorf("code = %v, want %s", err, CodeUnsupportedBuild)
	}
	if got := readSentinel(t, env.root, "coconut.dev.app"); got != "original" {
		t.Errorf("target touched: sentinel = %q", got)
	}
}

func TestInstallFailuresLeaveTargetUntouched(t *testing.T) {
	cases := []struct {
		name   string
		sigExt string
		mutate func(*releaseHooks, func([]byte) []byte)
		code   string
	}{
		{"download zip 404", ".minisig", func(h *releaseHooks, _ func([]byte) []byte) { h.zipStatus = http.StatusNotFound }, CodeDownloadFailed},
		{"download sig 404", ".minisig", func(h *releaseHooks, _ func([]byte) []byte) { h.sigStatus = http.StatusNotFound }, CodeDownloadFailed},
		{"release fetch fails", ".minisig", func(h *releaseHooks, _ func([]byte) []byte) { h.status = http.StatusBadGateway }, CodeDownloadFailed},
		{"no zip asset", ".minisig", func(h *releaseHooks, _ func([]byte) []byte) { h.noZipAsset = true }, CodeDownloadFailed},
		{"tampered zip", ".minisig", func(h *releaseHooks, _ func([]byte) []byte) {
			// Signature stays over the ORIGINAL bytes → verification_failed.
			tampered := append([]byte(nil), buildReleaseZip(t)...)
			tampered[len(tampered)-1] ^= 0xff
			h.zipBody = tampered
		}, CodeVerificationFailed},
		{"wrong public key", ".minisig", nil, CodeVerificationFailed},
		// The cases below serve mutated-but-VALIDLY-SIGNED zips, so
		// verification passes and the failure comes from the stage
		// under test.
		{"zip without bundle", ".minisig", func(h *releaseHooks, sign func([]byte) []byte) {
			h.zipBody = buildZipRaw(map[string]string{"README.txt": "nope"})
			h.sigBody = sign(h.zipBody)
		}, CodeExtractionFailed},
		{"zip-slip entry", ".minisig", func(h *releaseHooks, sign func([]byte) []byte) {
			h.zipBody = buildZipRaw(map[string]string{"../../evil.txt": "owned"})
			h.sigBody = sign(h.zipBody)
		}, CodeExtractionFailed},
		{"non-executable binary", ".minisig", func(h *releaseHooks, sign func([]byte) []byte) {
			// Rebuild the zip with a 0644 binary (mode lost in transit).
			var buf bytes.Buffer
			w := zip.NewWriter(&buf)
			hdr := &zip.FileHeader{Name: "coconut.app/Contents/MacOS/coconut", Method: zip.Deflate}
			hdr.SetMode(0o644)
			fw, _ := w.CreateHeader(hdr)
			fw.Write([]byte("#!/bin/sh\n"))
			w.Close()
			h.zipBody = buf.Bytes()
			h.sigBody = sign(h.zipBody)
		}, CodeExtractionFailed},
		{"spawn failure", ".minisig", nil, CodeSpawnFailed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := newInstallEnv(t, "v0.2.0", tc.sigExt, tc.mutate, "coconut.app")
			if tc.name == "wrong public key" {
				wrongPub, _ := testKey(t, "not-the-install-key")
				env.cfg.PublicKeys = []string{wrongPub}
			}
			if tc.name == "spawn failure" {
				env.cfg.SpawnHelper = func(pid int, targetApp, stagedBundle, configDir string) error {
					env.spawnArg = &spawnCall{pid, targetApp, stagedBundle, configDir}
					return fmt.Errorf("simulated spawn failure")
				}
			}
			result, err := runInstall(t, env)
			if err == nil {
				t.Fatalf("expected failure, got result %+v", result)
			}
			if result.Started {
				t.Error("result.Started = true on failure")
			}
			if code := ErrorCode(err); code != tc.code {
				t.Errorf("code = %q, want %q (err: %v)", code, tc.code, err)
			}
			// The target .app must be untouched: sentinel intact.
			if got := readSentinel(t, env.root, "coconut.app"); got != "original" {
				t.Errorf("target touched: sentinel = %q", got)
			}
			// No helper log written (spawn never happened or failed
			// before writing).
			if tc.name != "spawn failure" {
				if _, err := os.Stat(filepath.Join(env.cfg.ConfigDir, "update-helper.log")); err == nil {
					t.Error("helper log written without a successful spawn")
				}
			}
		})
	}
}

func TestInstallNotWritable(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("writability probe is meaningless as root")
	}
	env := newInstallEnv(t, "v0.2.0", ".minisig", nil, "coconut.app")
	if err := os.Chmod(env.root, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(env.root, 0o700) })
	_, err := runInstall(t, env)
	if ErrorCode(err) != CodeNotWritable {
		t.Errorf("code = %v, want %s", err, CodeNotWritable)
	}
	if got := readSentinel(t, env.root, "coconut.app"); got != "original" {
		t.Errorf("target touched: sentinel = %q", got)
	}
}

func TestInstallSuccessSpawnsHelperAndLeavesTargetForIt(t *testing.T) {
	for _, sigExt := range []string{".minisig", ".minisig2"} {
		env := newInstallEnv(t, "v0.2.0", sigExt, nil, "coconut.app")
		result, err := runInstall(t, env)
		if err != nil {
			t.Fatalf("%s: install failed: %v", sigExt, err)
		}
		if !result.Started || result.Tag != "v0.2.0" {
			t.Errorf("%s: result = %+v, want {started:true, tag:v0.2.0}", sigExt, result)
		}
		call := env.spawnArg
		if call == nil {
			t.Fatalf("%s: helper not spawned", sigExt)
		}
		if call.pid != os.Getpid() {
			t.Errorf("helper pid = %d, want %d", call.pid, os.Getpid())
		}
		if want := filepath.Join(env.root, "coconut.app"); call.targetApp != want {
			t.Errorf("targetApp = %q, want %q", call.targetApp, want)
		}
		if call.configDir != env.cfg.ConfigDir {
			t.Errorf("configDir = %q, want %q", call.configDir, env.cfg.ConfigDir)
		}
		// Staged bundle must be a validated coconut.app.
		staged := call.stagedBundle
		t.Cleanup(func() { _ = os.RemoveAll(filepath.Dir(staged)) }) // helper owns it in prod
		if filepath.Base(staged) != "coconut.app" {
			t.Errorf("stagedBundle = %q, want .../coconut.app", staged)
		}
		bin := filepath.Join(staged, "Contents", "MacOS", "coconut")
		info, err := os.Stat(bin)
		if err != nil || info.Mode().Perm()&0o111 == 0 {
			t.Errorf("staged binary missing or not executable: %v", err)
		}
		// Pre-spawn the target is still the ORIGINAL bundle.
		if got := readSentinel(t, env.root, "coconut.app"); got != "original" {
			t.Errorf("target touched pre-spawn: sentinel = %q", got)
		}
	}
}

// ---------------------------------------------------------------------------
// Helper input
// ---------------------------------------------------------------------------

func TestEmbeddedHelperScript(t *testing.T) {
	// Pinned delivery: go:embed of helper.sh with argv
	// <pid> <target.app> <staged.app> <configDir>.
	b, err := helperScript.ReadFile("helper.sh")
	if err != nil {
		t.Fatalf("embedded helper.sh missing: %v", err)
	}
	script := string(b)
	for _, want := range []string{
		"kill -0",                  // bounded PID wait
		"exit 1",                   // fail-closed paths
		".bak",                     // backup/restore
		"RESTORE FAILED",           // restore failure is loud
		`rm -rf "$STAGING_DIR"`,    // owns + removes the whole staging dir
		`dirname "$STAGED_BUNDLE"`, // staging dir derived from argv[3]
	} {
		if !strings.Contains(script, want) {
			t.Errorf("helper.sh missing %q", want)
		}
	}
	// Safety: while the PID is still alive the helper must exit NON-ZERO
	// without touching the bundle — the abort must precede any rm/mv.
	abort := strings.Index(script, "aborting — bundle untouched")
	firstMutate := strings.Index(script, `rm -rf "$BACKUP_APP"`)
	if abort < 0 || firstMutate < 0 || abort > firstMutate {
		t.Error("helper.sh: the still-alive abort must precede any bundle mutation")
	}

	// Extraction writes an executable copy into the staging dir.
	dir := t.TempDir()
	path, err := writeHelperScript(dir)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm()&0o111 == 0 {
		t.Errorf("extracted helper not executable: %v", err)
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != script {
		t.Error("extracted helper does not match the embedded script")
	}
}

func TestProbeWritable(t *testing.T) {
	dir := t.TempDir()
	if err := probeWritable(dir); err != nil {
		t.Errorf("probeWritable(writable) = %v, want nil", err)
	}
	if os.Geteuid() == 0 {
		t.Skip("read-only probe is meaningless as root")
	}
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	if err := probeWritable(dir); ErrorCode(err) != CodeNotWritable {
		t.Errorf("probeWritable(readonly) code = %v, want %s", err, CodeNotWritable)
	}
}

// ---------------------------------------------------------------------------
// Open-release fallback (D9)
// ---------------------------------------------------------------------------

func TestOpenReleasePage(t *testing.T) {
	dir := t.TempDir()
	var opened []string
	hook := func(url string) error { opened = append(opened, url); return nil }

	// Explicit URL wins.
	got, err := OpenReleasePage(dir, "https://example.com/r", hook)
	if err != nil || got != "https://example.com/r" || len(opened) != 1 {
		t.Fatalf("explicit: got %q, %v; opened %v", got, err, opened)
	}

	// Empty + cache → cached release URL.
	entry := cacheEntry{
		CheckedAt:      time.Now().Unix(),
		CurrentVersion: "v0.1.0",
		Result:         protocol.UpdateCheckResult{Available: true, ReleaseURL: "https://github.com/schoollabsio/coconut/releases/tag/v0.2.0"},
	}
	if err := saveCache(dir, entry); err != nil {
		t.Fatal(err)
	}
	got, err = OpenReleasePage(dir, "", hook)
	if err != nil || got != entry.Result.ReleaseURL || len(opened) != 2 {
		t.Fatalf("cached: got %q, %v; opened %v", got, err, opened)
	}

	// Empty + missing cache → in-envelope error; the page is NEVER
	// opened (pinned acceptance criterion — the hard-coded fallback was
	// removed; see PR #139 for the D10-vs-acceptance contradiction).
	emptyDir := t.TempDir()
	openedBefore := len(opened)
	if _, err := OpenReleasePage(emptyDir, "", hook); ErrorCode(err) != CodeInvalidURL {
		t.Errorf("missing cache: code = %v, want %s", err, CodeInvalidURL)
	}
	if len(opened) != openedBefore {
		t.Error("page opened despite missing cache")
	}

	// Corrupt cache → same in-envelope error, page never opened.
	corruptDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(corruptDir, CacheFileName), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenReleasePage(corruptDir, "", hook); ErrorCode(err) != CodeInvalidURL {
		t.Errorf("corrupt cache: code = %v, want %s", err, CodeInvalidURL)
	}
	if len(opened) != openedBefore {
		t.Error("page opened despite corrupt cache")
	}

	// Non-http(s) → invalid_url, nothing opened.
	before := len(opened)
	if _, err := OpenReleasePage(dir, "file:///etc/passwd", hook); ErrorCode(err) != CodeInvalidURL {
		t.Errorf("bad scheme: code = %v, want %s", err, CodeInvalidURL)
	}
	if len(opened) != before {
		t.Error("invalid URL was opened")
	}

	// Browser failure → open_failed.
	if _, err := OpenReleasePage(dir, "https://example.com", func(string) error { return fmt.Errorf("nope") }); ErrorCode(err) != CodeOpenFailed {
		t.Errorf("browser failure: code = %v, want %s", err, CodeOpenFailed)
	}

	// Nil hook → the pinned DefaultOpenBrowser (detached `open`). On
	// this platform the command either runs or fails; both are
	// acceptable — what matters is that nil no longer means open_failed
	// by construction.
	if _, err := OpenReleasePage(dir, "https://example.com", nil); err != nil && ErrorCode(err) != CodeOpenFailed {
		t.Errorf("nil hook: unexpected code %v", err)
	}
}
