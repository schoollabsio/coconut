// Package coreupdate provides internal/core's PRODUCTION Updater
// implementation (#193): a thin adapter wrapping internal/update's
// package functions behind the core.Updater interface, so internal/core
// depends only on the interface and the injectable seams
// (APIURL / HTTPClient / Now / SpawnHelper / OpenBrowser) are reachable
// through constructor wiring — not a process-global env var
// (COCONUT_UPDATE_API_URL) or package-internal function fields.
//
// This is the only package that wires internal/update's flow functions
// for the engine; app.go sets it as EngineConfig.Updater at attach time.
// internal/update itself is unchanged (pinned codes, cache-file format
// and seams per #102); a nil seam field selects internal/update's
// production default.
package coreupdate

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/jschool/coconut/internal/core"
	"github.com/jschool/coconut/internal/protocol"
	"github.com/jschool/coconut/internal/update"
)

// Updater implements core.Updater by delegating to internal/update.
type Updater struct {
	// APIURL overrides the releases/latest endpoint for Check/Install
	// (empty → internal/update's DefaultLatestReleaseAPI).
	APIURL string
	// HTTPClient overrides the fetch client used by Check/Install
	// (nil → internal/update's per-stage timeouts).
	HTTPClient *http.Client
	// Now overrides the wall clock used by Check's cache freshness
	// window (nil → time.Now).
	Now func() time.Time
	// SpawnHelper overrides the detached helper spawn performed by
	// Install (nil → internal/update's real spawn).
	SpawnHelper func(pid int, targetApp, stagedBundle, configDir string) error
	// OpenBrowser overrides the browser-open hook used by OpenRelease
	// (nil → internal/update's DefaultOpenBrowser, the detached macOS
	// `open`).
	OpenBrowser func(url string) error
}

var _ core.Updater = (*Updater)(nil)

// typedError is the adapter's carrier of the seam's failure-code contract
// (#225): it grafts the core-owned typed error onto the flow's own error
// WITHOUT touching that error's message or chain. The envelope message
// stays the incoming error's exact bytes — including any outer context a
// caller wrapped it with — while the code stays reachable to the engine's
// classifier through the grafted core-owned error.
//
// Both halves of the chain stay walkable: Error renders the incoming error's
// message verbatim, and Unwrap exposes the incoming error AND the
// core-owned error side by side, so every *update.Error and cause that was
// reachable from the incoming error is still reachable through the mapped
// one (nothing is severed, nothing is re-formatted).
type typedError struct {
	// cause is the incoming flow error, untouched (it renders the envelope
	// message and anchors the chain errors.Is walks).
	cause error
	// typed is the core-owned error the engine classifies the code through.
	typed *core.UpdateError
}

// Error renders the incoming error's message byte-for-byte — never a
// re-formatted copy, so wrapping context is never dropped.
func (e *typedError) Error() string { return e.cause.Error() }

// Unwrap exposes the incoming error and the core-owned typed error side by
// side, so errors.Is / errors.As over either half still resolve.
func (e *typedError) Unwrap() []error { return []error{e.cause, e.typed} }

// mapError maps internal/update's concrete typed failure onto the
// seam's core-owned error (#225), carrying the code through unchanged so
// the in-envelope code stays the flow's own and the message string stays
// byte-identical (a typed error that arrived already wrapped keeps its
// wrapper's context — see typedError). Errors that are not *update.Error
// pass through unwrapped — core owns the fallback code for those.
func mapError(err error) error {
	if err == nil {
		return nil
	}
	var e *update.Error
	if !errors.As(err, &e) {
		return err
	}
	return &typedError{
		cause: err,
		typed: &core.UpdateError{Code: e.Code, Message: e.Message, Err: e.Err},
	}
}

// Cached is the boot-time cache-read path (pinned: "snapshot() and the
// check use the same cache-read path").
func (u *Updater) Cached(configDir, currentVersion string) (protocol.UpdateCheckResult, bool) {
	return update.CachedResult(configDir, currentVersion)
}

// Check delegates to internal/update's check flow, forwarding the
// injectable seams.
func (u *Updater) Check(ctx context.Context, in core.UpdateCheckInput) (core.UpdateCheckOutcome, error) {
	out, err := update.CheckWithMeta(ctx, update.CheckConfig{
		CurrentVersion: in.CurrentVersion,
		ConfigDir:      in.ConfigDir,
		Force:          in.Force,
		APIURL:         u.APIURL,
		HTTPClient:     u.HTTPClient,
		Now:            u.Now,
	})
	if err != nil {
		return core.UpdateCheckOutcome{}, mapError(err)
	}
	return core.UpdateCheckOutcome{
		Result:          out.Result,
		ServedFromCache: out.ServedFromCache,
	}, nil
}

// Install delegates to internal/update's install flow, forwarding the
// injectable seams.
func (u *Updater) Install(ctx context.Context, in core.UpdateInstallInput) (protocol.UpdateInstallResult, error) {
	result, err := update.Install(ctx, update.InstallConfig{
		CurrentVersion: in.CurrentVersion,
		ConfigDir:      in.ConfigDir,
		Executable:     in.Executable,
		PublicKeys:     in.PublicKeys,
		APIURL:         u.APIURL,
		HTTPClient:     u.HTTPClient,
		SpawnHelper:    u.SpawnHelper,
	})
	if err != nil {
		return result, mapError(err)
	}
	return result, nil
}

// OpenRelease delegates to internal/update's open-release fallback.
func (u *Updater) OpenRelease(configDir, url string) (string, error) {
	resolved, err := update.OpenReleasePage(configDir, url, u.OpenBrowser)
	if err != nil {
		return resolved, mapError(err)
	}
	return resolved, nil
}
