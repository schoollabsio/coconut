// Package update implements the backend self-update flow (issue #102):
// check GitHub releases/latest, verify the signed release artifact
// against the embedded minisign public key, and install it by swapping
// the running .app bundle via a detached helper.
//
// Design constraints (mandatory, from #102):
//
//   - Pure Go: stdlib + go-minisign + Masterminds/semver only. This
//     package never imports wails, internal/core, or package main. All
//     dependencies (stamped main.version, core.ConfigDir, the
//     os.Executable target resolution, the browser-open hook, the quit
//     hook) are injected by the engine wiring (internal/core, wired by
//     app.go at attach time).
//   - This package never emits events and never touches the engine.
//     The update.available event (engine-emitted, real per-window seq)
//     is emitted by the engine's update.check intercept (issue #102's
//     pinned engine wiring); failures here are values, not panics or
//     logged noise.
//   - Failures leave the target .app untouched and emit nothing: the
//     target is only written by the detached helper, which is spawned
//     as the very last step.
//
// The accepted minisign public keys live in publickey.go as the
// maintainer-pasted PublicKeys list (#101 paste step, reshaped for key
// rotation by #154). The list is injected via InstallConfig.PublicKeys
// (EngineConfig.UpdatePublicKeys); app.go passes the embedded list.
// Verification is any-match but fail-closed: an empty list, an
// empty/whitespace entry, or any undecodable entry → verification_failed.
package update

import (
	"archive/zip"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/Masterminds/semver/v3"
	"github.com/jedisct1/go-minisign"
	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Pinned constants
// ---------------------------------------------------------------------------

const (
	// DefaultLatestReleaseAPI is the unauthenticated GitHub endpoint.
	// releases/latest excludes prereleases by definition.
	DefaultLatestReleaseAPI = "https://api.github.com/repos/schoollabsio/coconut/releases/latest"

	// CacheFileName lives in the shared config dir; sibling windows and
	// the check/install flows all share this one file.
	CacheFileName = "update-cache.json"

	// CacheTTL is the wall-clock freshness window for a cached verdict.
	CacheTTL = 24 * time.Hour

	// CheckTimeout bounds the releases/latest fetch (pinned: ≤ 10 s).
	CheckTimeout = 10 * time.Second

	// DownloadTimeout bounds the zip + signature downloads (pinned:
	// artifact fetch ≤ 10 min — a full app bundle can be large).
	DownloadTimeout = 10 * time.Minute

	// BundleName is the .app expected at the release zip root, and the
	// binary inside it.
	BundleName = "coconut.app"
	BundleBin  = "Contents/MacOS/coconut"

	userAgent = "coconut-updater"
)

// Stable failure codes (in-envelope Error values; pinned per stage).
const (
	CodeCheckFailed        = "check_failed"        // network/parse/no assets/unparseable latest
	CodeDownloadFailed     = "download_failed"     // release fetch or artifact download
	CodeVerificationFailed = "verification_failed" // minisign signature verify
	CodeExtractionFailed   = "extraction_failed"   // zip-slip / missing or invalid bundle
	CodeUnsupportedBuild   = "unsupported_build"   // no .app ancestor OR a .dev.app target
	CodeNotWritable        = "not_writable"        // writability pre-check of the target's parent
	CodeSpawnFailed        = "spawn_failed"        // detached helper spawn (NOT in the pinned
	// table — the table has no spawn-stage code; kept as an extension,
	// flagged for the manager on PR #139 rather than silently re-pinned)
	CodeInvalidURL = "invalid_url" // release URL not http(s) / missing-corrupt cache
	CodeOpenFailed = "open_failed" // browser open failed
)

// ErrNotRelease is the in-result error value for a dev/unparseable
// stamped version: a dev build never claims an update.
const ErrNotRelease = "not a release"

// Error is a typed, in-envelope failure. The engine routing maps it to an
// ErrResponse via ErrorCode; the Go error return of the Install path
// carries one of these on every failure stage.
type Error struct {
	Code    string
	Message string
	Err     error
}

func (e *Error) Error() string {
	if e.Err != nil {
		return fmt.Sprintf("update: %s: %s: %v", e.Code, e.Message, e.Err)
	}
	return fmt.Sprintf("update: %s: %s", e.Code, e.Message)
}

func (e *Error) Unwrap() error { return e.Err }

func newError(code, message string, err error) *Error {
	return &Error{Code: code, Message: message, Err: err}
}

// ErrorCode extracts the stable in-envelope code from an update failure.
func ErrorCode(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return CodeCheckFailed
}

// ---------------------------------------------------------------------------
// Version parsing
// ---------------------------------------------------------------------------

// parseVersion strips an optional leading "v" and parses strict semver.
// Dev stamps ("dev", "6e88d6b-dev", "dev-unknown") and anything else
// unparseable is reported as not-ok — the caller decides what that means
// (current → "not a release"; latest → check_failed).
func parseVersion(v string) (*semver.Version, bool) {
	v = strings.TrimSpace(v)
	v = strings.TrimPrefix(v, "v")
	sv, err := semver.StrictNewVersion(v)
	if err != nil {
		return nil, false
	}
	return sv, true
}

// ---------------------------------------------------------------------------
// Cache (<configDir>/update-cache.json)
// ---------------------------------------------------------------------------

// cacheEntry is the on-disk cache. The result is the exact
// UpdateCheckResult schema; CheckedAt drives the 24h TTL and
// CurrentVersion guards against serving a stale verdict to an upgraded
// build.
type cacheEntry struct {
	CheckedAt      int64                      `json:"checkedAt"` // unix seconds
	CurrentVersion string                     `json:"currentVersion"`
	Result         protocol.UpdateCheckResult `json:"result"`
}

func cachePath(configDir string) string {
	return filepath.Join(configDir, CacheFileName)
}

// loadCache reads + decodes the cache file. A missing or corrupt file is
// an error; callers treat any error as "no cache".
func loadCache(configDir string) (*cacheEntry, error) {
	raw, err := os.ReadFile(cachePath(configDir))
	if err != nil {
		return nil, err
	}
	var e cacheEntry
	if err := json.Unmarshal(raw, &e); err != nil {
		return nil, fmt.Errorf("corrupt update cache: %w", err)
	}
	if e.CheckedAt == 0 {
		return nil, errors.New("corrupt update cache: missing checkedAt")
	}
	return &e, nil
}

// cacheFresh reports whether the entry may be served for the given
// version at the given wall-clock time.
func (e *cacheEntry) cacheFresh(now time.Time, currentVersion string) bool {
	if e.CurrentVersion != currentVersion {
		return false
	}
	age := now.Sub(time.Unix(e.CheckedAt, 0))
	return age >= 0 && age < CacheTTL
}

// saveCache writes atomically (tmp + rename, PID-suffixed tmp like
// core.saveState) with an explicit 0o600 mode (pinned: same pattern as
// saveState).
func saveCache(configDir string, e cacheEntry) error {
	if err := os.MkdirAll(configDir, 0o755); err != nil {
		return err
	}
	tmp := filepath.Join(configDir, fmt.Sprintf(".%s.%d.tmp", CacheFileName, os.Getpid()))
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	b, err := json.Marshal(e)
	if err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Chmod(0o600); err != nil { // explicit, umask-proof
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, cachePath(configDir))
}

// ---------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------

// CheckConfig carries everything the engine wiring injects for a check.
type CheckConfig struct {
	// CurrentVersion is the stamped main.version ("dev" → not a release).
	CurrentVersion string
	// ConfigDir is the shared config dir (cache lives there).
	ConfigDir string
	// Force bypasses a fresh cache and refetches.
	Force bool
	// APIURL overrides the releases/latest endpoint (tests).
	APIURL string
	// HTTPClient overrides the fetch client (tests).
	HTTPClient *http.Client
	// Now overrides the wall clock (tests). Defaults to time.Now.
	Now func() time.Time
}

func (c CheckConfig) apiURL() string {
	if c.APIURL != "" {
		return c.APIURL
	}
	return DefaultLatestReleaseAPI
}

func (c CheckConfig) client() *http.Client {
	if c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: CheckTimeout}
}

func (c CheckConfig) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

// ghRelease is the defensive subset of the GitHub release JSON we parse.
// Anything unexpected (missing fields, wrong shapes, non-200) is a
// silent check failure — never a surfaced error.
type ghRelease struct {
	TagName string    `json:"tag_name"`
	Body    string    `json:"body"`
	HTMLURL string    `json:"html_url"`
	Assets  []ghAsset `json:"assets"`
}

type ghAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

var (
	zipNameRe = regexp.MustCompile(`.*\.zip$`) // .minisig/.minisig2 never match
	sigNameRe = regexp.MustCompile(`.*\.(minisig2|minisig)$`)
)

// CheckOutcome is what CheckWithMeta returns: the result plus the
// cache-served-ness the routing needs (pinned: "a cache-served check
// emits no event" — only a FRESH strictly-newer verdict may emit).
type CheckOutcome struct {
	Result          protocol.UpdateCheckResult
	ServedFromCache bool
}

// Check runs one update check with the pinned signature and returns
// just the result. Use CheckWithMeta when the caller needs to know
// whether the verdict was served from cache.
func Check(ctx context.Context, cfg CheckConfig) (protocol.UpdateCheckResult, error) {
	out, err := CheckWithMeta(ctx, cfg)
	return out.Result, err
}

// CheckWithMeta runs one update check: cache-first (unless Force), then
// an unauthenticated releases/latest fetch, strict semver compare, and
// a cache write on success only. ServedFromCache reports whether the
// verdict came from a fresh, version-matched cache file (zero network);
// the engine suppresses the update.available event in that case.
//
// All failures are silent and in-band: available: false + Error code,
// the previous cache is retained, nothing is written, and no event is
// emitted (eventing is the engine's job). The Go error return is
// reserved for programmer errors and is always nil today.
func CheckWithMeta(ctx context.Context, cfg CheckConfig) (CheckOutcome, error) {
	// A dev/unparseable stamp is a dev build: no network, no cache read
	// or write, no event — a conservative no-op.
	if _, ok := parseVersion(cfg.CurrentVersion); !ok {
		return CheckOutcome{Result: protocol.UpdateCheckResult{
			Available:      false,
			CurrentVersion: cfg.CurrentVersion,
			Error:          ErrNotRelease,
		}}, nil
	}

	// Fresh, version-matched cache → serve silently (zero network, no
	// event — the snapshot slice already carries the state).
	if !cfg.Force {
		if entry, err := loadCache(cfg.ConfigDir); err == nil && entry.cacheFresh(cfg.now(), cfg.CurrentVersion) {
			return CheckOutcome{Result: entry.Result, ServedFromCache: true}, nil
		}
	}

	rel, err := fetchLatest(ctx, cfg.client(), cfg.apiURL())
	if err != nil {
		return CheckOutcome{Result: checkFailedResult(cfg.CurrentVersion, err)}, nil
	}
	latest, ok := parseVersion(rel.TagName)
	if !ok {
		return CheckOutcome{Result: checkFailedResult(cfg.CurrentVersion, fmt.Errorf("unparseable release tag %q", rel.TagName))}, nil
	}
	if _, _, err := selectAssets(rel); err != nil {
		return CheckOutcome{Result: checkFailedResult(cfg.CurrentVersion, err)}, nil
	}

	result := protocol.UpdateCheckResult{
		// available only for a strictly greater release.
		Available:      latest.GreaterThan(mustParse(cfg.CurrentVersion)),
		CurrentVersion: cfg.CurrentVersion,
		LatestVersion:  rel.TagName,
		ReleaseURL:     rel.HTMLURL,
		Notes:          rel.Body,
	}
	// Cache write failure must not fail the check itself.
	_ = saveCache(cfg.ConfigDir, cacheEntry{
		CheckedAt:      cfg.now().Unix(),
		CurrentVersion: cfg.CurrentVersion,
		Result:         result,
	})
	return CheckOutcome{Result: result}, nil
}

// CachedResult is the shared cache-read path (pinned: "snapshot() and
// the check use the same cache-read path"). It returns the cached verdict
// iff the cache is valid — fresh (< 24 h) AND current-version-matched;
// ok is false for a missing, corrupt, stale, or version-mismatched cache.
// NewEngine seeds domainState.update through this.
func CachedResult(configDir, currentVersion string) (result protocol.UpdateCheckResult, ok bool) {
	entry, err := loadCache(configDir)
	if err != nil || !entry.cacheFresh(time.Now(), currentVersion) {
		return protocol.UpdateCheckResult{}, false
	}
	return entry.Result, true
}

func checkFailedResult(currentVersion string, err error) protocol.UpdateCheckResult {
	// The failure reason stays in-band; the detail never leaves the
	// process (silent failure discipline).
	_ = err
	return protocol.UpdateCheckResult{
		Available:      false,
		CurrentVersion: currentVersion,
		Error:          CodeCheckFailed,
	}
}

func mustParse(v string) *semver.Version {
	sv, _ := parseVersion(v)
	return sv
}

// fetchLatest performs the unauthenticated GET and defensively decodes
// the release JSON.
func fetchLatest(ctx context.Context, client *http.Client, url string) (*ghRelease, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", "application/vnd.github+json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("releases/latest: unexpected status %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20)) // 4 MiB ceiling
	if err != nil {
		return nil, err
	}
	var rel ghRelease
	if err := json.Unmarshal(body, &rel); err != nil {
		return nil, fmt.Errorf("malformed release JSON: %w", err)
	}
	if strings.TrimSpace(rel.TagName) == "" {
		return nil, errors.New("release JSON has no tag_name")
	}
	return &rel, nil
}

// selectAssets finds the release's single .zip asset and its signature.
// Exactly one .zip must exist; the signature is the .minisig2 or
// .minisig file whose name is the zip's name plus the extension.
func selectAssets(rel *ghRelease) (zipURL, sigURL string, err error) {
	var zips []ghAsset
	for _, a := range rel.Assets {
		if a.BrowserDownloadURL != "" && zipNameRe.MatchString(a.Name) {
			zips = append(zips, a)
		}
	}
	if len(zips) != 1 {
		return "", "", fmt.Errorf("expected exactly one .zip asset, found %d", len(zips))
	}
	zipAsset := zips[0]
	for _, a := range rel.Assets {
		if !sigNameRe.MatchString(a.Name) || a.BrowserDownloadURL == "" {
			continue
		}
		if a.Name == zipAsset.Name+".minisig2" || a.Name == zipAsset.Name+".minisig" {
			return zipAsset.BrowserDownloadURL, a.BrowserDownloadURL, nil
		}
	}
	return "", "", fmt.Errorf("no signature asset for %q", zipAsset.Name)
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

// InstallConfig carries everything the engine wiring injects for an install.
type InstallConfig struct {
	// CurrentVersion is the stamped main.version (recorded, not compared:
	// install always targets the latest release).
	CurrentVersion string
	// ConfigDir is the shared config dir (helper log lives there).
	ConfigDir string
	// Executable is the running binary path (os.Executable()). Empty →
	// resolved via os.Executable().
	Executable string
	// PublicKeys is the list of accepted minisign public keys (.pub block
	// content, one per entry). In production the engine injects the
	// embedded list from internal/update/publickey.go via
	// EngineConfig.UpdatePublicKeys. Verification is any-match (an
	// artifact signed by ANY entry verifies), but fails closed: an empty
	// list, any empty/whitespace entry, or any entry that fails to
	// decode → verification_failed (a bad entry is never skipped and the
	// rest verified against — a typo must surface, not be masked by the
	// other keys).
	PublicKeys []string

	// APIURL / HTTPClient override the release fetch (tests).
	APIURL     string
	HTTPClient *http.Client

	// SpawnHelper overrides the detached helper spawn (tests). Nil →
	// the real spawnHelper. Signature: (pid, targetApp, stagedBundle,
	// configDir).
	SpawnHelper func(pid int, targetApp, stagedBundle, configDir string) error
}

func (c InstallConfig) apiURL() string {
	if c.APIURL != "" {
		return c.APIURL
	}
	return DefaultLatestReleaseAPI
}

func (c InstallConfig) client(timeout time.Duration) *http.Client {
	if c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: timeout}
}

// Install performs the full install in strict order; every failure
// leaves the target .app untouched and returns a typed *Error:
//
//  1. resolve the target .app walking up from os.Executable
//     (no *.app ancestor OR a .dev.app target → unsupported_build,
//     per the pinned error table)
//  2. fetch releases/latest + select the .zip + signature assets
//     (→ download_failed)
//  3. download both into a fresh os.MkdirTemp staging dir
//     (→ download_failed; staging is removed on any failure)
//  4. verify the zip against the injected public key
//     (→ verification_failed)
//  5. unzip (zip-slip guarded) and validate <staging>/coconut.app with
//     an executable Contents/MacOS/coconut (→ extraction_failed)
//  6. pre-check writability of the target's parent dir
//     (→ not_writable)
//  7. spawn the detached helper (→ spawn_failed)
//
// On success the helper owns the staging dir (it cleans up post-quit)
// and the caller (the engine's update.install intercept) quits the app.
func Install(ctx context.Context, cfg InstallConfig) (protocol.UpdateInstallResult, error) {
	// 1. Target resolution.
	exe := cfg.Executable
	if exe == "" {
		var err error
		if exe, err = os.Executable(); err != nil {
			return protocol.UpdateInstallResult{}, newError(CodeUnsupportedBuild, "cannot resolve executable path", err)
		}
	}
	target, err := resolveTargetApp(exe)
	if err != nil {
		return protocol.UpdateInstallResult{}, err
	}

	// 2. Latest release + asset selection.
	rel, err := fetchLatest(ctx, cfg.client(CheckTimeout), cfg.apiURL())
	if err != nil {
		return protocol.UpdateInstallResult{}, newError(CodeDownloadFailed, "cannot fetch latest release", err)
	}
	zipURL, sigURL, err := selectAssets(rel)
	if err != nil {
		return protocol.UpdateInstallResult{}, newError(CodeDownloadFailed, "release has no downloadable signed zip", err)
	}

	// 3. Staging dir — owned by the helper on success, removed on any
	// failure.
	staging, err := os.MkdirTemp("", "coconut-update-*")
	if err != nil {
		return protocol.UpdateInstallResult{}, newError(CodeDownloadFailed, "cannot create staging dir", err)
	}
	success := false
	defer func() {
		if !success {
			_ = os.RemoveAll(staging)
		}
	}()

	zipPath := filepath.Join(staging, BundleName+".zip")
	sigExt := ".minisig"
	if strings.HasSuffix(sigURL, ".minisig2") {
		sigExt = ".minisig2"
	}
	sigPath := filepath.Join(staging, BundleName+".zip"+sigExt)

	// 4. Downloads.
	if err := downloadFile(ctx, cfg.client(DownloadTimeout), zipURL, zipPath); err != nil {
		return protocol.UpdateInstallResult{}, newError(CodeDownloadFailed, "cannot download release zip", err)
	}
	if err := downloadFile(ctx, cfg.client(DownloadTimeout), sigURL, sigPath); err != nil {
		return protocol.UpdateInstallResult{}, newError(CodeDownloadFailed, "cannot download release signature", err)
	}

	// 5. Signature verification against the injected public keys.
	if err := verifyArtifact(zipPath, sigPath, cfg.PublicKeys); err != nil {
		return protocol.UpdateInstallResult{}, err
	}

	// 6. Extraction + bundle validation.
	if err := extractBundle(staging, zipPath); err != nil {
		return protocol.UpdateInstallResult{}, err
	}
	stagedBundle := filepath.Join(staging, BundleName)

	// 7. Writability pre-check of the target's parent dir.
	if err := probeWritable(filepath.Dir(target)); err != nil {
		return protocol.UpdateInstallResult{}, err
	}

	// 8. Detached helper spawn — the first step that can affect the
	// world outside staging. Nothing above touched the target.
	spawn := cfg.SpawnHelper
	if spawn == nil {
		spawn = spawnHelper
	}
	if err := spawn(os.Getpid(), target, stagedBundle, cfg.ConfigDir); err != nil {
		return protocol.UpdateInstallResult{}, newError(CodeSpawnFailed, "cannot spawn update helper", err)
	}

	success = true
	return protocol.UpdateInstallResult{Started: true, Tag: rel.TagName}, nil
}

// resolveTargetApp walks up from the executable to the first ancestor
// ending in .app. The pinned error table maps BOTH "no .app ancestor"
// (dev run) and ".dev.app target" (dev-run packaged layout) to
// unsupported_build.
func resolveTargetApp(exe string) (string, error) {
	dir := filepath.Dir(exe)
	for {
		base := filepath.Base(dir)
		if strings.HasSuffix(base, ".app") {
			if strings.HasSuffix(base, ".dev.app") {
				return "", newError(CodeUnsupportedBuild, fmt.Sprintf("refusing to update a dev-run bundle (%s)", base), nil)
			}
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", newError(CodeUnsupportedBuild, "running outside a packaged .app bundle", nil)
		}
		dir = parent
	}
}

// downloadFile streams url to dest with the updater User-Agent.
func downloadFile(ctx context.Context, client *http.Client, url, dest string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s: unexpected status %d", url, resp.StatusCode)
	}
	f, err := os.Create(dest)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, resp.Body); err != nil {
		f.Close()
		os.Remove(dest)
		return err
	}
	return f.Close()
}

// verifyArtifact checks the zip's minisign signature against the list of
// accepted public keys (#101's paste step lands the production list in
// publickey.go; tests inject fixture keys). The rules (issue #154):
//
//   - ALL entries must decode before ANY verification happens. An empty
//     list, an empty/whitespace entry, or an undecodable entry →
//     verification_failed. A corrupt entry is never skipped: skipping
//     would silently verify against the remaining keys and could mask a
//     rotation mistake (e.g. dropping a key that is still in use).
//   - Verification is any-match: if ANY decoded key verifies the
//     signature → nil. This is what the rotation playbook needs (ship
//     [key1, key2] signed with key1, then sign with key2 only).
//   - No key verified the signature → verification_failed.
func verifyArtifact(zipPath, sigPath string, publicKeys []string) error {
	if len(publicKeys) == 0 {
		return newError(CodeVerificationFailed, "no public keys configured", nil)
	}
	keys := make([]minisign.PublicKey, 0, len(publicKeys))
	for _, entry := range publicKeys {
		if strings.TrimSpace(entry) == "" {
			return newError(CodeVerificationFailed, "empty public key entry", nil)
		}
		pk, err := minisign.DecodePublicKey(entry)
		if err != nil {
			return newError(CodeVerificationFailed, "invalid public key", err)
		}
		keys = append(keys, pk)
	}
	sigText, err := os.ReadFile(sigPath)
	if err != nil {
		return newError(CodeVerificationFailed, "cannot read signature file", err)
	}
	sig, err := minisign.DecodeSignature(string(sigText))
	if err != nil {
		return newError(CodeVerificationFailed, "invalid signature file", err)
	}
	var lastErr error
	for _, pk := range keys {
		ok, err := pk.VerifyFromFile(zipPath, sig)
		if err == nil && ok {
			return nil
		}
		// A non-matching key ID or an invalid signature surfaces as an
		// error (go-minisign reports both via err, not ok); in a multi-key
		// list that only means "this entry did not sign it" — keep trying
		// the remaining keys.
		lastErr = err
	}
	if lastErr != nil {
		return newError(CodeVerificationFailed, "signature verification failed", lastErr)
	}
	return newError(CodeVerificationFailed, "signature verification failed", nil)
}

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

// probeWritable checks that new files can be created in dir via a
// temp-file probe (+ remove).
func probeWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".coconut-writability-*")
	if err != nil {
		return newError(CodeNotWritable, "target parent directory is not writable", err)
	}
	name := f.Name()
	f.Close()
	os.Remove(name)
	return nil
}

// ---------------------------------------------------------------------------
// Detached helper (pinned: go:embed helper.sh, argv <pid> <target.app>
// <staged.app> <configDir>)
// ---------------------------------------------------------------------------

// helperScript is the embedded swap helper (issue #102's pinned delivery
// mechanism: go:embed of helper.sh, same pattern as frontend/dist). It is
// extracted into the staging dir at install time and spawned detached with
// argv <pid> <target.app> <staged.app> <configDir>. The helper is the ONLY
// post-quit writer of the bundle.
//
//go:embed helper.sh
var helperScript embed.FS

// helperFileName is the name the embedded script is extracted under inside
// the staging dir (the helper removes the whole staging dir — itself
// included — as its last act; POSIX unlink-of-open-file keeps bash's
// script fd readable).
const helperFileName = "coconut-update-helper.sh"

// writeHelperScript extracts the embedded helper into dir (0o700) and
// returns its path.
func writeHelperScript(dir string) (string, error) {
	b, err := helperScript.ReadFile("helper.sh")
	if err != nil {
		return "", err
	}
	path := filepath.Join(dir, helperFileName)
	if err := os.WriteFile(path, b, 0o700); err != nil {
		return "", err
	}
	return path, nil
}

// spawnHelper launches the detached swap helper: the extracted helper.sh
// with argv <pid> <target.app> <staged.app> <configDir>, a new session
// (Setsid) so it survives our exit, and stdout/stderr appended to
// <configDir>/update-helper.log. It never waits for the helper — the
// helper outlives the app by design.
func spawnHelper(pid int, targetApp, stagedBundle, configDir string) error {
	staging := filepath.Dir(stagedBundle)
	helperPath, err := writeHelperScript(staging)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(configDir, 0o755); err != nil {
		return err
	}
	logPath := filepath.Join(configDir, "update-helper.log")
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	cmd := exec.Command(helperPath,
		strconv.Itoa(pid), targetApp, stagedBundle, configDir)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		logFile.Close()
		return err
	}
	// Reap asynchronously and release our copy of the log fd; the
	// helper holds its own inherited fd.
	go func() {
		_ = cmd.Wait()
		logFile.Close()
	}()
	return nil
}

// ---------------------------------------------------------------------------
// Open-release fallback (D9 — the universal escape hatch)
// ---------------------------------------------------------------------------

// Open-release fallback — opens the release page in the user's browser.
//
// Pinned acceptance-criteria reading (issue #102): "update.open_release
// opens the cached release page; a missing/corrupt cache responds with an
// in-envelope error (and the page is never opened)." NOTE: the issue body
// is internally contradictory here — the D10 fallback text ("the user
// never lands on a dead end", universal hard-coded releases page) conflicts
// with the acceptance criterion implemented below. This implements the
// acceptance-criteria reading; the contradiction is escalated to the
// manager on PR #139 rather than silently re-pinned.
//
// An explicit url (validated http(s)) still wins when provided; the
// browser hook is injectable for tests (nil → DefaultOpenBrowser, the
// pinned detached macOS `open`). It returns the resolved URL.
func OpenReleasePage(configDir, url string, openBrowser func(string) error) (string, error) {
	target := strings.TrimSpace(url)
	if target == "" {
		entry, err := loadCache(configDir)
		if err != nil || strings.TrimSpace(entry.Result.ReleaseURL) == "" {
			// Missing or corrupt cache → in-envelope error; the page is
			// never opened (pinned acceptance criterion).
			return "", newError(CodeInvalidURL, "no cached release URL (cache missing or corrupt)", err)
		}
		target = strings.TrimSpace(entry.Result.ReleaseURL)
	}
	if !strings.HasPrefix(target, "http://") && !strings.HasPrefix(target, "https://") {
		return "", newError(CodeInvalidURL, "release URL must be http(s): "+target, nil)
	}
	if openBrowser == nil {
		openBrowser = DefaultOpenBrowser
	}
	if err := openBrowser(target); err != nil {
		return "", newError(CodeOpenFailed, "cannot open browser", err)
	}
	return target, nil
}

// DefaultOpenBrowser is the pinned browser hook: a detached, best-effort
// macOS `open <url>` (never blocks the caller; Start without Wait).
func DefaultOpenBrowser(url string) error {
	cmd := exec.Command("open", url)
	return cmd.Start()
}
