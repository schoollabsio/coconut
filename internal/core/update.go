// update.* command routing (issue #102): off-actor intercepts in
// Engine.HandleCommand (the workspace.pick pattern), the actor-side
// update-slice write + sequenced update.available emission, and the
// post-install quit scheduling. Together with NewEngine's cache seeding,
// this is the only place internal/core talks to internal/update.
package core

import (
	"context"
	"encoding/json"
	"os"
	"time"

	"github.com/jschool/coconut/internal/protocol"
	"github.com/jschool/coconut/internal/update"
)

// updateAPIURLOverride redirects the releases/latest endpoint for tests
// (mirroring COCONUT_CONFIG_DIR's dev/test override); empty in
// production → the internal/update default.
func updateAPIURLOverride() string {
	return os.Getenv("COCONUT_UPDATE_API_URL")
}

// updateCheckedInput carries a computed check result to the actor: the
// update slice is actor-owned (single writer), and the event emission
// needs the actor's seq space.
type updateCheckedInput struct {
	cmd     protocol.Command
	outcome update.CheckOutcome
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
	outcome, err := update.CheckWithMeta(ctx, update.CheckConfig{
		CurrentVersion: e.cfg.CurrentVersion,
		ConfigDir:      e.cfg.ConfigDir,
		Force:          req.BypassCache,
		APIURL:         updateAPIURLOverride(),
	})
	if err != nil {
		// Reserved for programmer errors; domain failures travel
		// in-band (available:false + error code), never as Go errors.
		return respondErr(cmd, update.ErrorCode(err), err.Error())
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
	result, err := update.Install(ctx, update.InstallConfig{
		CurrentVersion: e.cfg.CurrentVersion,
		ConfigDir:      e.cfg.ConfigDir,
		Executable:     e.cfg.SelfPath,
		// PublicKeys is the accepted-key list pasted into
		// internal/update/publickey.go (#101 paste step, list shape per
		// #154), injected by app.go via EngineConfig.UpdatePublicKeys.
		// Any-match verification, fail-closed on an empty list / empty
		// entry / undecodable entry (verification_failed).
		PublicKeys:  e.cfg.UpdatePublicKeys,
		APIURL:      updateAPIURLOverride(),
		SpawnHelper: e.updateSpawn, // nil → internal/update's real spawn
	})
	if err != nil {
		e.autoOpenReleasePage()
		return respondErr(cmd, update.ErrorCode(err), err.Error())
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
	if _, err := update.OpenReleasePage(e.cfg.ConfigDir, "", e.updateOpenBrowser); err != nil {
		return respondErr(cmd, update.ErrorCode(err), err.Error())
	}
	return respondOK(cmd, map[string]any{})
}

// autoOpenReleasePage is the best-effort, detached fallback opener used
// when a user-initiated install fails: it never blocks or fails the
// erroring command path.
func (e *Engine) autoOpenReleasePage() {
	go func() {
		_, _ = update.OpenReleasePage(e.cfg.ConfigDir, "", e.updateOpenBrowser)
	}()
}
