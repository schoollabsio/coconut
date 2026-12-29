// Package updateerror is the single source of the update failure
// contract: the typed error, the stable in-envelope codes, and the
// code-extraction helper are defined here once, and every package that
// constructs or classifies update failures routes through this one type
// (issue #265). No consumer keeps a mirrored copy, so the byte-identical
// envelope-message contract ("update: <code>: <message>: <err>", or
// "update: <code>: <message>" when Err is nil) and the pinned stable
// codes cannot silently drift out of sync between packages.
//
// The package is a leaf: it imports only the standard library, so the
// update flow (internal/update), the engine seam (internal/core) and the
// production adapter (internal/coreupdate) can adopt it without new
// module dependencies and without import cycles.
package updateerror

import (
	"errors"
	"fmt"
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

// Error is the typed, in-envelope failure. The engine routing maps it to an
// ErrResponse via Code; the Go error return of the update flows carries
// one of these on every failure stage.
type Error struct {
	// Code is the stable in-envelope failure code (e.g. "check_failed",
	// "unsupported_build", "invalid_url").
	Code string
	// Message is the human-readable failure message; together with Code
	// and Err it forms the envelope message via Error().
	Message string
	// Err is the optional wrapped error (nil → the message ends after
	// Message).
	Err error
}

// Error renders the envelope message string — the one definition of the
// format every consumer depends on, byte-identical for both forms.
func (e *Error) Error() string {
	if e.Err != nil {
		return fmt.Sprintf("update: %s: %s: %v", e.Code, e.Message, e.Err)
	}
	return fmt.Sprintf("update: %s: %s", e.Code, e.Message)
}

// Unwrap exposes the wrapped error (nil when none).
func (e *Error) Unwrap() error { return e.Err }

// New constructs a typed update failure.
func New(code, message string, err error) *Error {
	return &Error{Code: code, Message: message, Err: err}
}

// Code extracts the stable in-envelope code from an update failure.
// Anything that is not an *Error falls back to the pinned "check_failed"
// code — the behavior pinned on all three command paths, preserved
// rather than re-decided.
func Code(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return CodeCheckFailed
}
