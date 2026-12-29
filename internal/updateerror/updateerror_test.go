package updateerror

import (
	"errors"
	"fmt"
	"testing"
)

// TestErrorRendersEnvelopeMessage pins the byte-identical envelope
// message contract (#265's single source): with Err set the rendering is
// "update: <code>: <message>: <err>", and with Err nil it ends after
// the message. Both forms are the exact strings the consuming packages
// (internal/update, internal/core, internal/coreupdate) depend on.
func TestErrorRendersEnvelopeMessage(t *testing.T) {
	cause := errors.New("connection refused")

	withErr := &Error{Code: "download_failed", Message: "cannot fetch latest release", Err: cause}
	if got, want := withErr.Error(), "update: download_failed: cannot fetch latest release: connection refused"; got != want {
		t.Errorf("Error() with Err = %q, want %q", got, want)
	}

	withoutErr := &Error{Code: "open_failed", Message: "no cached release URL"}
	if got, want := withoutErr.Error(), "update: open_failed: no cached release URL"; got != want {
		t.Errorf("Error() without Err = %q, want %q", got, want)
	}
}

// TestNew pins the constructor: New carries Code/Message/Err 1:1 into
// the shared type.
func TestNew(t *testing.T) {
	cause := errors.New("bad url")
	got := New("invalid_url", "no cached release URL", cause)
	if got.Code != "invalid_url" || got.Message != "no cached release URL" || got.Err != cause {
		t.Errorf("New = %+v, want Code/Message/Err carried 1:1", got)
	}
}

// TestUnwrap pins the chain: Unwrap exposes the wrapped error (and only
// the wrapped error), so errors.Is / errors.As over the cause still
// resolve through a typed failure.
func TestUnwrap(t *testing.T) {
	cause := errors.New("dial tcp")
	err := New("download_failed", "cannot fetch latest release", cause)
	if !errors.Is(err, cause) {
		t.Error("errors.Is(err, cause) = false; Unwrap lost the cause")
	}
	if u := (&Error{Code: "open_failed", Message: "m"}).Unwrap(); u != nil {
		t.Errorf("Unwrap of a nil-Err error = %v, want nil", u)
	}
}

// TestCodeExtraction pins the extractor's contract: the stable code rides
// the typed error through any amount of wrapping, and anything that is
// not the typed error falls back to the pinned "check_failed" code.
func TestCodeExtraction(t *testing.T) {
	typed := New("verification_failed", "signature verification failed", nil)
	if got := Code(typed); got != "verification_failed" {
		t.Errorf("Code(typed) = %q, want verification_failed", got)
	}

	wrapped := fmt.Errorf("install stage: %w", typed)
	if got := Code(wrapped); got != "verification_failed" {
		t.Errorf("Code(wrapped typed) = %q, want the code carried through the chain", got)
	}

	plain := errors.New("plain failure")
	if got := Code(plain); got != "check_failed" {
		t.Errorf("Code(plain) = %q, want the pinned fallback check_failed", got)
	}
	if got := Code(fmt.Errorf("context: %w", plain)); got != "check_failed" {
		t.Errorf("Code(wrapped plain) = %q, want the pinned fallback check_failed", got)
	}
	if got := Code(nil); got != "check_failed" {
		t.Errorf("Code(nil) = %q, want the pinned fallback check_failed", got)
	}
}

// TestCodeConstants pins the stable codes: the exported constants and
// the literal values that travel in the envelope are the same single
// source.
func TestCodeConstants(t *testing.T) {
	codes := map[string]string{
		"check_failed":        CodeCheckFailed,
		"download_failed":     CodeDownloadFailed,
		"verification_failed": CodeVerificationFailed,
		"extraction_failed":   CodeExtractionFailed,
		"unsupported_build":   CodeUnsupportedBuild,
		"not_writable":        CodeNotWritable,
		"spawn_failed":        CodeSpawnFailed,
		"invalid_url":         CodeInvalidURL,
		"open_failed":         CodeOpenFailed,
	}
	for want, got := range codes {
		if got != want {
			t.Errorf("code constant = %q, want %q", got, want)
		}
	}
}
