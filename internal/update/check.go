package update

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/Masterminds/semver/v3"
	"github.com/jschool/coconut/internal/protocol"
)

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
