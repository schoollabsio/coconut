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

// mapError is the adapter's single seam for updater failures (#265): the
// failure contract is single-sourced in internal/updateerror and
// internal/update constructs that shared type directly, so there is nothing
// left to graft — the incoming error already carries the shared typed
// error, its message renders verbatim (no re-formatting, no dropped
// wrapping context), and its chain stays walkable. The engine's classifier
// resolves the code through the shared type (internal/updateerror.Code)
// wherever the error flows; errors that are not the typed error pass
// through unchanged and the shared extractor falls back to the pinned
// "check_failed" code for those.
func mapError(err error) error {
	if err == nil {
		return nil
	}
	return err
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
