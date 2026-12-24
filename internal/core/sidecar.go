package core

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/jschool/coconut/internal/bundled"
	"github.com/jschool/coconut/internal/piadapter"
	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Sidecar lifecycle (all actor-only: *Locked methods run on the actor)
// ---------------------------------------------------------------------------

// startSidecarLocked launches the pi sidecar for an agent in the current
// workspace. switchTo (a transcript path) forces a session switch;
// otherwise the agent's recorded last session is restored unless fresh is
// true. Messages are rebuilt before done is called.
func (e *Engine) startSidecarLocked(agentSlug, switchTo string, fresh bool, done func(error)) {
	if e.state.workspacePath == "" {
		if done != nil {
			done(errors.New("no workspace configured"))
		}
		return
	}

	s := e.state.settings
	// Issue #105 decision (a): a custom provider may be saved with zero models
	// until discovery runs — validation only warns, so remind the user at
	// agent-start time that the provider cannot serve a model yet.
	if p, custom := s.Providers[s.Provider]; custom && !isKnownProvider(s.Provider) && len(p.Models) == 0 {
		e.notify("warning", fmt.Sprintf("custom provider %q has no models yet — run discovery in Settings → Provider before using it", s.Provider))
	}
	ws := e.state.app.ws(e.state.workspacePath)
	agent := ws.agent(agentSlug)
	effective, err := applyPendingRename(e.state.workspacePath, agentSlug, agent)
	if err != nil {
		// Containment escape or failed move: the rename is cancelled and
		// state is untouched; surface it and keep the old slug.
		e.notify("warning", "agent directory rename skipped: "+err.Error())
	}
	if effective != agentSlug {
		// Deferred rename landed: re-key the agent under its new slug.
		delete(ws.Agents, agentSlug)
		ws.Agents[effective] = agent
		if ws.LastAgent == agentSlug {
			ws.LastAgent = effective
		}
		agentSlug = effective
	}
	sessionDir, err := ensureAgentDir(e.state.workspacePath, agentSlug)
	if err != nil {
		if done != nil {
			done(err)
		}
		return
	}
	if err := adoptLegacySessionFile(e.state.workspacePath, agentSlug, agent); err != nil {
		// Containment escape or failed move: cancelled, state untouched.
		e.notify("warning", "legacy session adoption skipped: "+err.Error())
	}
	ws.LastAgent = agentSlug
	e.state.agentSlug = agentSlug
	e.state.agentName = agent.Name
	_ = saveState(e.cfg.ConfigDir, e.state.app)
	// Issue #213: the per-agent env file lives in the app config dir (keyed by
	// workspace + slug), never inside the workspace. Pre-create its directory
	// (0700) so the file's home is app-owned before the sidecar starts; a
	// failure here is not fatal — the extension creates the directory when it
	// writes an approved env, and without an env file no env is applied (R4).
	if envFile, err := AgentEnvFile(e.cfg.ConfigDir, e.state.workspacePath, agentSlug); err == nil {
		_ = os.MkdirAll(filepath.Dir(envFile), 0o700)
	}

	// Resolution+assembly goes through the EngineConfig seam (issue #224);
	// the concrete buildLaunchSpec wiring is reached only when no builder
	// is injected. The assembled spec then feeds the #192 SidecarFactory
	// seam below.
	buildSpec := buildLaunchSpec
	if e.cfg.LaunchSpecBuilder != nil {
		buildSpec = e.cfg.LaunchSpecBuilder
	}
	spec := buildSpec(e.cfg, s, agent.Name, e.state.workspacePath, agentSlug, sessionDir)
	// Saved custom-provider credentials must be materialized into the
	// sidecar config alongside the settings.
	if err := prepareSidecarConfigWithCredentials(e.cfg.ConfigDir, s, e.state.customCredentials); err != nil {
		if done != nil {
			done(err)
		}
		return
	}

	// Construction goes through the EngineConfig seam (issue #192); the
	// package factory is reached only via defaultSidecarClient when no
	// factory is injected.
	newClient := defaultSidecarClient
	if e.cfg.SidecarFactory != nil {
		newClient = e.cfg.SidecarFactory
	}
	client, proc, err := newClient(spec)
	if err != nil {
		if done != nil {
			done(err)
		}
		return
	}

	e.pi = client
	e.piProc = proc
	e.piUp = true

	// Pump pi events into the actor.
	go func() {
		for ev := range client.Events() {
			select {
			case e.inbox <- piEventInput{ev: ev}:
			case <-e.done:
				return
			}
		}
	}()
	go func() {
		<-client.Exited()
		select {
		case e.inbox <- piGoneInput{client: client, err: client.ExitErr()}:
		case <-e.done:
		}
	}()

	// Post-start: identify session, optionally restore, rebuild history.
	e.sendPi("get_state", nil, func(resp piadapter.Response, err error) {
		if err != nil || !resp.Success {
			if done != nil {
				if err != nil {
					done(fmt.Errorf("sidecar get_state: %w", err))
				} else {
					done(fmt.Errorf("sidecar get_state: %s", resp.Err))
				}
			}
			return
		}
		var st struct {
			SessionFile   string `json:"sessionFile"`
			SessionName   string `json:"sessionName"`
			ThinkingLevel string `json:"thinkingLevel"`
		}
		_ = json.Unmarshal(resp.Data, &st)
		if st.ThinkingLevel != "" {
			e.state.thinkingLevel = st.ThinkingLevel
		}
		agent := e.state.app.ws(e.state.workspacePath).agent(e.state.agentSlug)
		if st.SessionName != "" && st.SessionName != agent.Name {
			// pi is display-name authoritative after a restore.
			e.state.agentName = st.SessionName
			agent.Name = st.SessionName
		}

		sessionFile := st.SessionFile

		finish := func() {
			// Tool call reconstruction (synchronous file read) and
			// message reconstruction (async pi RPC) are independent
			// siblings — no semantic ordering. Run the sync ones
			// first, then kick off the async message fetch.
			e.rebuildToolCallsLocked(sessionFile)
			// The content library is per-agent: rescan from disk, then pick
			// the panel content (the session's last shown doc, restored
			// from args above, wins; otherwise the library's newest entry).
			e.rescanContentLibraryLocked()
			e.reconcileContentSelectionLocked()
			e.rebuildMessagesLocked(func() {
				e.state.resequenceRestoredTimeline()
				e.emitEvent(protocol.EvSessionRestored, map[string]any{
					"workspacePath": e.state.workspacePath,
					"agentName":     e.state.agentName,
					"agentSlug":     e.state.agentSlug,
				}, "")
				if done != nil {
					done(nil)
				}
			})
		}

		// Capture the session the user had open BEFORE this fresh transcript
		// overwrites it. The fresh transcript is only kept when nothing gets
		// restored (or restore fails and we fall back to fresh).
		recorded := agent.LastSessionFile

		target := switchTo
		if target == "" && !fresh {
			target = recorded
		}

		restoreTo := ""
		if target != "" && st.SessionFile != target && bundled.RegularFile(target) {
			restoreTo = target
		}

		if restoreTo == "" {
			// No restore — keep the fresh transcript.
			if st.SessionFile != "" && agent.LastSessionFile != st.SessionFile {
				agent.LastSessionFile = st.SessionFile
				_ = saveState(e.cfg.ConfigDir, e.state.app)
			}
			finish()
			return
		}

		e.sendPi("switch_session", map[string]any{"sessionPath": restoreTo}, func(resp piadapter.Response, err error) {
			if err != nil || !resp.Success {
				// Restore failed — fall back to the fresh transcript.
				e.notify("warning", "could not restore previous session; starting fresh")
				if st.SessionFile != "" && agent.LastSessionFile != st.SessionFile {
					agent.LastSessionFile = st.SessionFile
					_ = saveState(e.cfg.ConfigDir, e.state.app)
				}
				finish()
				return
			}
			agent.LastSessionFile = restoreTo
			sessionFile = restoreTo
			_ = saveState(e.cfg.ConfigDir, e.state.app)
			// Refresh the live thinking level (a new session may
			// carry a different level) before restoring history.
			e.sendPi("get_state", nil, func(r2 piadapter.Response, err2 error) {
				if err2 == nil && r2.Success {
					var st2 struct {
						ThinkingLevel string `json:"thinkingLevel"`
					}
					_ = json.Unmarshal(r2.Data, &st2)
					if st2.ThinkingLevel != "" {
						e.state.thinkingLevel = st2.ThinkingLevel
					}
				}
				finish()
			})
		})
	})
}

func (e *Engine) stopSidecarLocked() {
	client := e.pi
	proc := e.piProc
	// Mark the sidecar as intentionally stopping BEFORE any wait: clear the
	// engine's references first so the exit watcher's queued piGoneInput is
	// ignored by onSidecarGone (which only restarts when the exited client is
	// still the engine's current one). This keeps the invariant that
	// onSidecarGone cannot restart during an intentional stop, even when the
	// caller follows the stop with its own startSidecarLocked.
	e.pi = nil
	e.piProc = nil
	e.piUp = false
	if client != nil {
		// Closing stdin asks pi to exit normally. Its RPC message_end listeners
		// run before the transcript append, so killing the process immediately
		// can lose the final assistant message even after the UI received it.
		// Give the sidecar a short grace period to flush and exit on its own.
		// The bounded wait stalls the actor loop (agent switch, settings save,
		// workspace change, shutdown) for at most ~2s; that is acceptable
		// because it guarantees the final flush, and the forced kill below
		// bounds the stall.
		_ = client.Close()
		if !client.WaitForExit(2*time.Second) && proc != nil {
			_ = proc.Kill()
		}
	} else if proc != nil {
		_ = proc.Kill()
	}
}

// onSidecarGone handles unexpected sidecar exit (docs/plans/PLAN.md §11.3).
// Exits from a client that is no longer the engine's current sidecar are
// ignored: stopSidecarLocked clears e.pi before waiting, and a newer
// startSidecarLocked installs a different client, so an intentionally
// stopped or already-replaced sidecar can never trigger a restart here.
func (e *Engine) onSidecarGone(client SidecarClient, err error) {
	if client != e.pi {
		return
	}
	wasUp := e.piUp
	e.pi = nil
	e.piProc = nil
	e.piUp = false
	if !wasUp {
		return
	}

	e.emitEvent(protocol.EvSidecarLost, protocol.AgentFailedPayload{
		Error:   "pi_sidecar_exited",
		Message: errString(err, "sidecar exited"),
	}, "")

	if e.state.agentStatus != protocol.StatusIdle {
		e.state.agentStatus = protocol.StatusError
		e.emitEvent(protocol.EvAgentFailed, protocol.AgentFailedPayload{
			Error:   "pi_sidecar_exited",
			Message: "The agent process exited unexpectedly.",
		}, "")
		e.emitEvent(protocol.EvAgentStatusChanged, map[string]string{"status": e.state.agentStatus}, "")
	}

	// Single automatic restart attempt with session restore.
	e.state.resetAgent()
	e.startSidecarLocked(e.state.agentSlug, "", false, func(err error) {
		if err != nil {
			e.notify("error", "sidecar restart failed: "+err.Error())
			return
		}
		e.notify("info", "agent restarted; previous session restored where possible")
	})
}

// ---------------------------------------------------------------------------
// launch spec assembly (incl. the fakepi dev seam)
// ---------------------------------------------------------------------------

func buildLaunchSpec(cfg EngineConfig, s Settings, agentName, workspace, agentSlug, sessionDir string) piadapter.LaunchSpec {
	agentDir := filepath.Join(cfg.ConfigDir, "agent")

	binary := os.Getenv("COCONUT_PI_BINARY")
	if binary == "" {
		binary = piadapter.ResolveBinary(cfg.SelfPath)
	}

	// Issue #213: the agent env file is app-managed in the config dir, keyed by
	// workspace + agent slug — never inside the (potentially untrusted)
	// workspace. If the path cannot be resolved (or is not absolute),
	// COCONUT_AGENT_ENV is passed EMPTY: the extension treats an empty value
	// as unset and applies no persisted env (fail closed), and the explicit
	// empty override also blocks any ambient COCONUT_AGENT_ENV from the app
	// process env from leaking through MergedEnv.
	agentEnvFile, _ := AgentEnvFile(cfg.ConfigDir, workspace, agentSlug)
	if !filepath.IsAbs(agentEnvFile) {
		agentEnvFile = ""
	}

	// fakepi development seam: COCONUT_PI_BINARY points at a fakepi
	// build; it takes -scenario instead of pi's flags.
	if strings.Contains(filepath.Base(binary), "fakepi") {
		args := []string{}
		if sc := os.Getenv("COCONUT_PI_SCENARIO"); sc != "" {
			args = append(args, "-scenario", sc)
		}
		env := []string{
			"COCONUT_SYSTEM_PROMPT_FILE=" + filepath.Join(filepath.Dir(sessionDir), "system-prompt.md"),
			"COCONUT_FAKEPI_TRANSCRIPT_DIR=" + sessionDir,
		}
		// Same fail-closed contract as the real branch (piadapter.
		// BuildLaunchSpec): always emit COCONUT_AGENT_ENV, empty when the path
		// is unusable, so an ambient value can never leak through.
		env = append([]string{"COCONUT_AGENT_ENV=" + agentEnvFile}, env...)
		return piadapter.LaunchSpec{
			Binary: binary,
			Args:   args,
			Dir:    workspace,
			Env:    env,
		}
	}

	launchSettings := s
	launchSettings.BashWhitelist = append([]string(nil), s.BashWhitelist...)
	launchSettings.EnsureBashWhitelist(environmentBashWhitelist()...)
	return piadapter.BuildLaunchSpec(piadapter.SidecarSettings{
		Provider: s.Provider,
		Model:    s.Model,
		APIKey:   sidecarAPIKey(s),
		// APIKeyEnv intentionally unset: piadapter resolves the env var names
		// from its canonical provider table (with the conventional fallback
		// for custom providers).
		BashWhitelist:    launchSettings.BashWhitelist,
		AgentEnvFile:     agentEnvFile,
		SystemPromptFile: filepath.Join(filepath.Dir(sessionDir), "system-prompt.md"),
		SessionName:      agentName,
	}, workspace, agentDir, sessionDir, cfg.ExtensionPath, binary)
}

// sidecarAPIKey is the key injected via env: only for a built-in provider
// without a providers: entry (an overridden provider's key lives in
// models.json instead).
func sidecarAPIKey(s Settings) string {
	if _, overridden := s.Providers[s.Provider]; overridden {
		return ""
	}
	return s.APIKey
}

func errString(err error, fallback string) string {
	if err == nil {
		return fallback
	}
	return err.Error()
}
