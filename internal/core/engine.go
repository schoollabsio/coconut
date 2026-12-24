// Package core is the authoritative backend: single-writer actor,
// sequencer, snapshot engine, command router, and pi event normalizer.
// See docs/plans/PLAN.md §3.2 and §8.
package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/jschool/coconut/internal/piadapter"
	"github.com/jschool/coconut/internal/pilogin"
	"github.com/jschool/coconut/internal/protocol"
)

// EngineConfig wires the engine to its environment. Emit is invoked on
// the actor goroutine with a ready-to-serialize envelope; it must be
// safe to call from there (wails EventsEmit is).
// BootSpec is the one-shot bootstrap target for a window opened for a
// specific agent ("open in new window"). Consumed by the first
// session.restore: that agent opens in that workspace instead of the
// shared "last agent".
//
// A Fresh spec boots a window to NOTHING selected: no restore, no
// state write, no sidecar, and no shared last-agent inheritance — and
// that freshness is durable for the engine's lifetime (see freshBoot),
// not just for the first restore.
type BootSpec struct {
	WorkspacePath string
	AgentSlug     string
	AgentName     string // for state + window title
	SessionFile   string // optional: a specific session to restore
	Fresh         bool   // boot to nothing selected: no restore, no state write, no sidecar
}

type EngineConfig struct {
	ConfigDir     string                 // app config dir (agent/, sessions/, settings.json inside)
	ExtensionPath string                 // pi-extension/coconut.ts
	SelfPath      string                 // os.Executable(), for sidecar resolution
	PickDir       func() (string, error) // native directory dialog
	Emit          func(env any)
	Boot          *BootSpec // optional one-shot bootstrap target

	// Update feature (issue #102). CurrentVersion is the stamped
	// main.version; Quit is wired by app.go at attach time (wails
	// application quit). UpdatePublicKeys carries the embedded minisign
	// public-key LIST (#101's internal/update/publickey.go paste-in —
	// added alongside the pinned CurrentVersion/Quit pair; the paste-in
	// is never pre-created here). Any matching entry verifies a release
	// (key rotation, #154); an empty/undecodable list fails closed
	// (verification_failed).
	CurrentVersion   string
	Quit             func()
	UpdatePublicKeys []string

	// Updater is the engine's injectable seam into the update flows
	// (#193): REQUIRED — app.go wires the production adapter
	// (internal/coreupdate, wrapping internal/update); tests inject
	// in-memory stubs. NewEngine fails closed on a nil Updater, and the
	// engine never calls internal/update's flow functions directly.
	Updater Updater

	// HTTPClient is the optional injectable HTTP seam for model discovery
	// (issue #194). When nil, discovery uses the historical default:
	// &http.Client{Timeout: discoveryTimeout}. Tests may inject a client
	// with a stub transport to exercise discovery without a live server.
	HTTPClient *http.Client

	// SidecarFactory / LoginHelperFactory are the optional construction
	// seams for the engine's two low-level clients (issue #192). When nil,
	// the engine uses the default wiring (defaultSidecarClient /
	// defaultLoginHelperClient in clients.go), so the production attach
	// path in app.go is unchanged. Tests may inject in-process fakes that
	// bypass COCONUT_PI_BINARY / COCONUT_LOGIN_HELPER and never spawn a
	// subprocess.
	SidecarFactory     SidecarFactory
	LoginHelperFactory LoginHelperFactory

	// LaunchSpecBuilder is the optional resolution+assembly seam for the
	// sidecar launch spec (issue #224). When nil, startSidecarLocked uses
	// buildLaunchSpec (sidecar.go) — today's production path, honoring
	// COCONUT_PI_BINARY / COCONUT_PI_SCENARIO through the concrete piadapter
	// resolution+assembly. Tests may inject a builder that returns a
	// sentinel spec, bypassing every concrete resolution and assembly call
	// before the SidecarFactory seam is consulted.
	//
	// The signature deliberately has NO error return: the seam cannot
	// report a resolution failure, so whatever it returns (including a
	// zero-value LaunchSpec or an empty Binary) reaches the #192
	// construction seam verbatim, and a construction failure surfaces
	// through the command channels (pi_start_failed on the workspace/agent
	// command, "sidecar restart failed" on the restart path).
	LaunchSpecBuilder func(cfg EngineConfig, s Settings, agentName, workspace, agentSlug, sessionDir string) piadapter.LaunchSpec

	// LoginHelperResolver is the optional resolution seam for the login
	// helper's binary/env (issue #224). When nil, startLoginHelperLocked
	// uses defaultLoginHelperResolver (clients.go) — today's production
	// path, honoring COCONUT_LOGIN_HELPER through the concrete pilogin
	// resolution. Tests may inject a resolver that returns sentinel
	// binary/env, so the LoginHelperFactory seam is reached with zero
	// concrete resolution and no env-var reads.
	//
	// The signature deliberately has NO error return: the seam cannot
	// report a resolution failure, so an empty binary flows verbatim
	// into the #192 LoginHelperFactory seam, and the construction
	// failure surfaces as helper_failed on the auth command response.
	LoginHelperResolver func(cfg EngineConfig) (binary string, env []string)
}

// Engine is the backend orchestrator. All state mutation happens on the
// actor goroutine (docs/plans/PLAN.md §8.1); public methods are safe from anywhere.
type Engine struct {
	cfg EngineConfig

	bootSpec *BootSpec // consumed once by session.restore (actor-only)
	// freshBoot marks a fresh (blank) window for its whole lifetime:
	// every session.restore answers needsWorkspace and the engine never
	// falls into the shared last-agent restore path. Set from BootSpec.Fresh
	// and cleared only when the user actually picks a workspace
	// (cmdWorkspaceSet). Actor-only.
	freshBoot bool
	inbox     chan input
	done      chan struct{}

	state *domainState
	seq   uint64

	// sidecar
	pi     SidecarClient
	piProc *os.Process
	piUp   bool

	// async pi command continuations
	contCounter int64
	conts       map[int64]contEntry

	// login helper (auth flows; spawned on demand, shares the sidecar's
	// agent dir for auth.json / models.json)
	loginClient LoginHelperClient
	loginProc   *os.Process

	// in-flight login (at most one)
	activeLoginID       string
	activeLoginProvider string

	// async helper command continuations
	helperContCounter int64
	helperConts       map[int64]func(resp pilogin.Response, err error)

	// updater is the injected update-flow dependency (#193, from
	// EngineConfig.Updater — never nil; NewEngine fails closed). See
	// update.go.
	updater Updater

	// stream coalescing (docs/plans/PLAN.md §10.1)
	pendingStreams map[string]any
	flushDue       bool
}

type contEntry struct {
	name string
	fn   func(resp piadapter.Response, err error)
}

type input interface{ coreInput() }

type cmdInput struct {
	cmd     protocol.Command
	respond chan []byte
}

type snapshotInput struct {
	respond chan []byte
}

type piEventInput struct{ ev piadapter.Event }

// piGoneInput carries the sidecar client that exited, so the actor can
// ignore exits from sidecars that were already intentionally stopped or
// replaced (see onSidecarGone). The client is compared by identity
// against the engine's current one: interface comparison preserves the
// *piadapter.Client pointer semantics the guard was written against.
type piGoneInput struct {
	client SidecarClient
	err    error
}

type piRespInput struct {
	id   int64
	resp piadapter.Response
	err  error
}

type loginEventInput struct{ ev pilogin.Event }
type loginGoneInput struct{ err error }
type loginRespInput struct {
	id   int64
	resp pilogin.Response
	err  error
}

type flushInput struct{}
type shutdownInput struct{}
type windowStateInput struct{ fullscreen bool }

func (cmdInput) coreInput()         {}
func (snapshotInput) coreInput()    {}
func (piEventInput) coreInput()     {}
func (piGoneInput) coreInput()      {}
func (piRespInput) coreInput()      {}
func (loginEventInput) coreInput()  {}
func (loginGoneInput) coreInput()   {}
func (loginRespInput) coreInput()   {}
func (flushInput) coreInput()       {}
func (shutdownInput) coreInput()    {}
func (windowStateInput) coreInput() {}

// NewEngine loads settings and prepares state; no sidecar yet.
func NewEngine(cfg EngineConfig) (*Engine, error) {
	if cfg.Updater == nil {
		return nil, errors.New("core: EngineConfig.Updater is required (#193)")
	}
	if cfg.ConfigDir == "" {
		dir, err := ConfigDir()
		if err != nil {
			return nil, fmt.Errorf("core: config dir: %w", err)
		}
		cfg.ConfigDir = dir
	}
	for _, sub := range []string{"", "agent", "sessions"} {
		dir := filepathJoin(cfg.ConfigDir, sub)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, err
		}
	}

	e := &Engine{
		cfg:            cfg,
		updater:        cfg.Updater,
		bootSpec:       cfg.Boot,
		inbox:          make(chan input, 256),
		done:           make(chan struct{}),
		state:          newDomainState(),
		conts:          map[int64]contEntry{},
		helperConts:    map[int64]func(resp pilogin.Response, err error){},
		pendingStreams: map[string]any{},
	}
	e.state.settings, e.state.settingsRaw = loadSettingsYAML(cfg.ConfigDir)
	if extra := os.Getenv("COCONUT_BASH_WHITELIST"); extra != "" {
		e.state.settings.EnsureBashWhitelist(strings.Split(extra, ",")...)
	}
	e.state.app = loadState(cfg.ConfigDir)
	if boot := cfg.Boot; boot != nil && boot.Fresh {
		// Fresh window (issue #106): never inherit the shared last
		// workspace/agent — the engine boots with an empty workspace/agent
		// for its lifetime, until the user picks a workspace.
		e.freshBoot = true
		e.state.workspacePath = ""
		e.state.agentSlug = ""
		e.state.agentName = ""
		e.state.app.WorkspacePath = ""
	} else {
		e.state.workspacePath = e.state.app.WorkspacePath
		if slug := e.state.app.ws(e.state.workspacePath).LastAgent; slug != "" {
			e.state.agentSlug = slug
			e.state.agentName = e.state.app.ws(e.state.workspacePath).agent(slug).Name
		}
	}
	// Seed the update slice from the shared cache-read path (pinned:
	// "snapshot() and the check use the same cache-read path"). Zero
	// network at boot; sibling windows share the cache file. The slice
	// is always present (defaults to available:false until a check
	// runs) and is NOT reset by resetAgent.
	if cached, ok := e.updater.Cached(cfg.ConfigDir, cfg.CurrentVersion); ok {
		e.state.update = cached
	} else {
		e.state.update = protocol.UpdateCheckResult{CurrentVersion: cfg.CurrentVersion}
	}
	return e, nil
}

// Run is the actor loop. Blocks until Shutdown or ctx cancel.
func (e *Engine) Run(ctx context.Context) {
	defer close(e.done)
	for {
		select {
		case in := <-e.inbox:
			if _, ok := in.(shutdownInput); ok {
				e.stopSidecarLocked()
				e.stopLoginHelperLocked()
				return
			}
			e.handle(in)
		case <-ctx.Done():
			e.stopSidecarLocked()
			e.stopLoginHelperLocked()
			return
		}
	}
}

// Shutdown stops the actor and the sidecar.
func (e *Engine) Shutdown() {
	select {
	case e.inbox <- shutdownInput{}:
	case <-e.done:
	}
	<-e.done
}

// HandleCommand processes one serialized command envelope and returns
// the serialized command_response. Called from wails bindings. ctx is
// the caller's context (cancellation reaches the off-actor update
// flows).
func (e *Engine) HandleCommand(ctx context.Context, raw []byte) []byte {
	cmd, err := protocol.ParseCommand(raw)
	if err != nil {
		resp := protocol.ErrResponse("", "bad_envelope", err.Error())
		b, _ := json.Marshal(resp)
		return b
	}

	// The native directory dialog can block for minutes; it must not run
	// on the actor goroutine. Intercept here instead.
	if cmd.Name == protocol.CmdWorkspacePick {
		return e.handleWorkspacePickOffActor(cmd)
	}

	// Model discovery is an HTTP call (seconds at worst); same treatment.
	if cmd.Name == protocol.CmdCustomProviderDiscover {
		return e.handleCustomProviderDiscoverOffActor(cmd)
	}

	// update.* (issue #102) intercepts off-actor, the workspace.pick
	// pattern: check/install can block on the network for seconds to
	// minutes and must never run on the actor. update.check forwards its
	// computed result to the actor (single writer of the update slice +
	// sequenced event); install/open_release respond directly.
	switch cmd.Name {
	case protocol.CmdUpdateCheck:
		return e.handleUpdateCheckOffActor(cmd, ctx)
	case protocol.CmdUpdateInstall:
		return e.handleUpdateInstallOffActor(cmd, ctx)
	case protocol.CmdUpdateOpenRelease:
		return e.handleUpdateOpenReleaseOffActor(cmd)
	}

	respond := make(chan []byte, 1)
	e.inbox <- cmdInput{cmd: cmd, respond: respond}
	return <-respond
}

// RequestSnapshot returns a serialized snapshot envelope.
func (e *Engine) RequestSnapshot() []byte {
	respond := make(chan []byte, 1)
	e.inbox <- snapshotInput{respond: respond}
	return <-respond
}

// SetWindowState updates the OS window fullscreen state (macOS). Safe to
// call from any goroutine; routed through the actor inbox for sequencing.
func (e *Engine) SetWindowState(fullscreen bool) {
	select {
	case e.inbox <- windowStateInput{fullscreen: fullscreen}:
	case <-e.done:
	}
}

// ---------------------------------------------------------------------------
// actor dispatch
// ---------------------------------------------------------------------------

func (e *Engine) handle(in input) {
	switch v := in.(type) {
	case cmdInput:
		e.routeCommand(v.cmd, v.respond)
	case snapshotInput:
		v.respond <- e.buildSnapshot()
	case piEventInput:
		e.normalizePiEvent(v.ev)
	case piGoneInput:
		e.onSidecarGone(v.client, v.err)
	case piRespInput:
		if entry, ok := e.conts[v.id]; ok {
			delete(e.conts, v.id)
			entry.fn(v.resp, v.err)
		}
	case loginEventInput:
		e.handleLoginHelperEvent(v.ev)
	case loginGoneInput:
		e.onLoginHelperGone(v.err)
	case loginRespInput:
		if fn, ok := e.helperConts[v.id]; ok {
			delete(e.helperConts, v.id)
			fn(v.resp, v.err)
		}
	case flushInput:
		e.flushStreamsLocked()
	case updateCheckedInput:
		e.onUpdateChecked(v)
	case windowStateInput:
		e.emitEvent(protocol.EvWindowStateChanged,
			protocol.WindowStatePayload{Fullscreen: v.fullscreen}, "")
	}
}

// ---------------------------------------------------------------------------
// emission (actor-only)
// ---------------------------------------------------------------------------

// emitEvent assigns the global sequence number and emits a state event.
// Pending stream payloads flush first to preserve causal order.
func (e *Engine) emitEvent(name string, payload any, correlationID string) {
	e.flushStreamsLocked()
	e.seq++
	e.cfg.Emit(protocol.Event{
		Type:          "event",
		Seq:           e.seq,
		Name:          name,
		Payload:       payload,
		Timestamp:     nowMs(),
		CorrelationID: correlationID,
	})
}

// emitStream coalesces a high-frequency stream payload (latest wins per
// stream name) and schedules a flush within ~12ms (docs/plans/PLAN.md §10.1).
func (e *Engine) emitStream(name string, payload any) {
	e.pendingStreams[name] = payload
	if !e.flushDue {
		e.flushDue = true
		time.AfterFunc(12*time.Millisecond, func() {
			select {
			case e.inbox <- flushInput{}:
			case <-e.done:
			}
		})
	}
}

func (e *Engine) flushStreamsLocked() {
	if len(e.pendingStreams) == 0 {
		e.flushDue = false
		return
	}
	for name, payload := range e.pendingStreams {
		e.cfg.Emit(protocol.Stream{Type: "stream", Name: name, Payload: payload})
	}
	e.pendingStreams = map[string]any{}
	e.flushDue = false
}

func (e *Engine) notify(level, message string) {
	e.emitEvent(protocol.EvNotification, protocol.NotificationPayload{Level: level, Message: message}, "")
}

// buildSnapshot (actor-only) serializes the current snapshot envelope.
func (e *Engine) buildSnapshot() []byte {
	env := protocol.Snapshot{
		Type:  "snapshot",
		Seq:   e.seq,
		State: e.state.snapshot(),
	}
	b, _ := json.Marshal(env)
	return b
}

// ---------------------------------------------------------------------------
// sidecar command plumbing (actor-only)
// ---------------------------------------------------------------------------

// sendPi issues a pi command; the continuation runs back on the actor.
func (e *Engine) sendPi(name string, fields map[string]any, cont func(resp piadapter.Response, err error)) {
	e.contCounter++
	id := e.contCounter
	e.conts[id] = contEntry{name: name, fn: cont}

	pi := e.pi
	if pi == nil {
		delete(e.conts, id)
		cont(piadapter.Response{}, errors.New("sidecar not running"))
		return
	}

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		resp, err := pi.Command(ctx, name, fields)
		select {
		case e.inbox <- piRespInput{id: id, resp: resp, err: err}:
		case <-e.done:
		}
	}()
}

// sendPiRaw sends a fire-and-forget message (e.g. extension_ui_response).
func (e *Engine) sendPiRaw(obj map[string]any) {
	if e.pi == nil {
		return
	}
	_ = e.pi.Send(obj)
}

func filepathJoin(a, b string) string {
	if b == "" {
		return a
	}
	return a + string(os.PathSeparator) + b
}
