// update.* command routing (issue #102): off-actor intercepts in
// Engine.HandleCommand (the workspace.pick pattern), the actor-side
// update-slice write + sequenced update.available emission, and the
// post-install quit scheduling. Together with NewEngine's cache seeding,
// this is the only place internal/core reaches the update flows — and,
// since #193, it reaches them ONLY through the injectable Updater
// interface (EngineConfig.Updater, wired by app.go to the production
// adapter in internal/coreupdate). Since #225 the failure-code contract
// is core-owned as well, and since #265 it is single-sourced in
// internal/updateerror: updater failures are classified in-envelope via
// the shared typed error (internal/core imports no update-flow package at
// all, and none of the four flow functions (CachedResult / CheckWithMeta /
// Install / OpenReleasePage) are called from internal/core).
package core

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jschool/coconut/internal/protocol"
	"github.com/jschool/coconut/internal/updateerror"
)

// ---------------------------------------------------------------------------
// Failure contract (single-sourced in internal/updateerror, #265)
// ---------------------------------------------------------------------------
//
// The typed failure and the code-extraction helper are defined exactly
// once, in internal/updateerror. The engine's seam classifies through
// that one type (#225's in-envelope failure-code contract is unchanged);
// no mirrored copy lives in this package, so the byte-identical
// envelope-message format ("update: <code>: <message>: <err>", or
// "update: <code>: <message>" when Err is nil) and the pinned stable
// codes cannot drift out of sync with the other consumers.

// UpdateError is the typed failure of the Updater seam (alias of the
// shared type, #225): the seam's in-envelope failure-code contract lives
// on the abstraction side, so an Updater implementation never has to
// construct a concrete implementation package's error values to honor
// stable envelope codes.
type UpdateError = updateerror.Error

// failureCode extracts the stable in-envelope failure code from an
// updater error (#225's classifier, single-sourced in
// internal/updateerror per #265). Anything that is not the typed error
// falls back to the pinned "check_failed" code — today's behavior on all
// three command paths, preserved rather than re-decided.
func failureCode(err error) string {
	return updateerror.Code(err)
}

// Updater is the engine's seam into the update flows (#193). The engine
// depends only on this interface; the production implementation (set by
// app.go via EngineConfig.Updater) lives in internal/coreupdate, and
// tests inject in-memory stubs — no process-global env var, no
// package-internal function fields, no concrete package-level calls.
//
// Implementations must preserve the seam's in-band failure discipline
// (#225, core-owned): domain failures travel as error values carrying the
// shared typed error (classified in-envelope via failureCode →
// internal/updateerror.Code) or as result payloads with Available:false —
// the engine maps Go errors to in-envelope responses and never emits an
// event for a failed check. A failure that is not the typed error maps to
// the pinned "check_failed" code. The two halves are independent: the
// envelope message is the error's own Error() string, verbatim, and the
// code is classified off the chain — so an implementation that wraps an
// error must keep that error's message and chain intact rather than
// rebuilding (and re-prefixing) the message from the code's fields.
type Updater interface {
	// Cached is the boot-time cache-read (shared with the check flow's
	// cache path): the cached verdict iff the cache is fresh and
	// current-version-matched. NewEngine seeds domainState.update with
	// it; ok is false for a missing, stale, or version-mismatched cache.
	Cached(configDir, currentVersion string) (protocol.UpdateCheckResult, bool)

	// Check runs one update check. Force bypasses a fresh cache. The
	// outcome reports whether the verdict was cache-served (pinned: a
	// cache-served check emits no update.available event).
	Check(ctx context.Context, in UpdateCheckInput) (UpdateCheckOutcome, error)

	// Install downloads, verifies and stages the latest signed release
	// and spawns the detached helper. On success the engine schedules
	// the post-install quit AFTER the response; on failure it
	// best-effort calls OpenRelease.
	Install(ctx context.Context, in UpdateInstallInput) (protocol.UpdateInstallResult, error)

	// OpenRelease opens the cached release page in the user's browser
	// (url "" → the cached verdict's release URL). A missing/corrupt
	// cache yields an in-envelope error (invalid_url) and the page is
	// never opened. Returns the resolved URL.
	OpenRelease(configDir, url string) (string, error)
}

// UpdateCheckInput carries the engine's per-call inputs for one
// update.check.
type UpdateCheckInput struct {
	// ConfigDir is the shared config dir (the update cache lives there).
	ConfigDir string
	// CurrentVersion is the stamped main.version ("dev" → not a release,
	// a conservative no-op the implementation owns).
	CurrentVersion string
	// Force bypasses a fresh cache and refetches (bypassCache).
	Force bool
}

// UpdateCheckOutcome is what Updater.Check returns: the result plus the
// cache-served-ness the routing needs (pinned: "a cache-served check
// emits no event" — only a FRESH strictly-newer verdict may emit).
type UpdateCheckOutcome struct {
	Result          protocol.UpdateCheckResult
	ServedFromCache bool
}

// UpdateInstallInput carries the engine's per-call inputs for one
// update.install.
type UpdateInstallInput struct {
	// ConfigDir is the shared config dir (the helper log lives there).
	ConfigDir string
	// CurrentVersion is the stamped main.version (recorded, not compared).
	CurrentVersion string
	// Executable is the running binary path (os.Executable()).
	Executable string
	// PublicKeys is the accepted minisign public-key list (#101's
	// artifact, injected by app.go via EngineConfig.UpdatePublicKeys);
	// an empty or undecodable list fails closed (verification_failed).
	PublicKeys []string
}

// updateCheckedInput carries a computed check result to the actor: the
// update slice is actor-owned (single writer), and the event emission
// needs the actor's seq space.
type updateCheckedInput struct {
	cmd     protocol.Command
	outcome UpdateCheckOutcome
	respond chan []byte
}

func (updateCheckedInput) coreInput() {}

// handleUpdateCheckOffActor runs one update check OFF the actor (it can
// block on the network for up to the pinned 10 s), then forwards the
// result to the actor, which sets domainState.update and — only when a
// FRESH check reports strictly newer — emits update.available with the
// window's real seq (pinned: a cache-served check emits no event; the
// snapshot slice already carries the state).
func (e *Engine) handleUpdateCheckOffActor(cmd protocol.Command, ctx context.Context) []byte {
	var req protocol.UpdateCheckPayload
	if len(cmd.Payload) > 0 {
		if err := json.Unmarshal(cmd.Payload, &req); err != nil {
			return respondErr(cmd, "bad_payload", "update.check needs {bypassCache?}")
		}
	}
	outcome, err := e.updater.Check(ctx, UpdateCheckInput{
		ConfigDir:      e.cfg.ConfigDir,
		CurrentVersion: e.cfg.CurrentVersion,
		Force:          req.BypassCache,
	})
	if err != nil {
		// Reserved for programmer errors; domain failures travel
		// in-band (available:false + error code), never as Go errors.
		return respondErr(cmd, failureCode(err), err.Error())
	}
	respond := make(chan []byte, 1)
	e.inbox <- updateCheckedInput{cmd: cmd, outcome: outcome, respond: respond}
	return <-respond
}

// onUpdateChecked is the actor-side half of update.check (actor-only).
func (e *Engine) onUpdateChecked(v updateCheckedInput) {
	e.state.update = v.outcome.Result
	if !v.outcome.ServedFromCache && v.outcome.Result.Available {
		// available implies strictly-newer (Check guarantees it). The
		// event carries the window's real seq (emitEvent assigns it) and
		// flows through the frontend's dedupe/gap-resync pipeline.
		e.emitEvent(protocol.EvUpdateAvailable, v.outcome.Result, v.cmd.ID)
	}
	v.respond <- respondOK(v.cmd, v.outcome.Result)
}

// handleUpdateInstallOffActor downloads, verifies and stages the latest
// signed release, then spawns the detached helper. No actor involvement.
// On success the app quits AFTER the serialized response is returned
// (small deferred delay, never synchronously before delivery). Any
// failure responds in-envelope and best-effort opens the release page
// (a user-initiated install never dead-ends; a missing cache simply
// opens nothing — see the D10-vs-acceptance contradiction flagged on
// PR #139).
func (e *Engine) handleUpdateInstallOffActor(cmd protocol.Command, ctx context.Context) []byte {
	result, err := e.updater.Install(ctx, UpdateInstallInput{
		ConfigDir:      e.cfg.ConfigDir,
		CurrentVersion: e.cfg.CurrentVersion,
		Executable:     e.cfg.SelfPath,
		// PublicKeys is #101's artifact (internal/update/publickey.go),
		// injected by app.go via EngineConfig.UpdatePublicKeys. An empty
		// or undecodable list fails closed (verification_failed).
		PublicKeys: e.cfg.UpdatePublicKeys,
	})
	if err != nil {
		e.autoOpenReleasePage()
		return respondErr(cmd, failureCode(err), err.Error())
	}
	b := respondOK(cmd, result)
	// Quit AFTER the response is serialized; the short delay keeps the
	// quit from racing the response delivery back to the frontend.
	if e.cfg.Quit != nil {
		go func() {
			time.Sleep(250 * time.Millisecond)
			e.cfg.Quit()
		}()
	}
	return b
}

// handleUpdateOpenReleaseOffActor opens the cached release page (pinned:
// a missing/corrupt cache responds with an in-envelope error and the
// page is never opened). The command is pinned with NO payload
// ("Cmd.UpdateOpenRelease — {}") — any payload is ignored, not parsed —
// and the ok response carries no url data (the pinned contract has no
// open_release data payload; the frontend gets the URL from the
// snapshot's update slice, not from this response). No actor
// involvement.
func (e *Engine) handleUpdateOpenReleaseOffActor(cmd protocol.Command) []byte {
	if _, err := e.updater.OpenRelease(e.cfg.ConfigDir, ""); err != nil {
		return respondErr(cmd, failureCode(err), err.Error())
	}
	return respondOK(cmd, map[string]any{})
}

// autoOpenReleasePage is the best-effort, detached fallback opener used
// when a user-initiated install fails: it never blocks or fails the
// erroring command path.
func (e *Engine) autoOpenReleasePage() {
	go func() {
		_, _ = e.updater.OpenRelease(e.cfg.ConfigDir, "")
	}()
}
