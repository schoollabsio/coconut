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
// The production minisign public keys live in publickey.go as an embedded
// LIST (#101's paste-in artifact — never pre-created here). The list is
// injected via InstallConfig.PublicKeys (EngineConfig.UpdatePublicKeys);
// app.go passes the embedded list once the paste-in lands. An artifact
// verifies if ANY entry in the list matches the signature (key rotation);
// anything other than a fully decodable, non-empty list fails closed.
package update

import (
	"errors"
	"fmt"
	"time"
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
