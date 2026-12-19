package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/jschool/coconut/internal/core"
	"github.com/jschool/coconut/internal/piadapter"
	"github.com/jschool/coconut/internal/protocol"
	"github.com/jschool/coconut/internal/update"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// App is the Wails-bound application facade and the multi-window manager.
// The bound surface is protocol-pure by design:
//
//	Command(ctx, reqJSON) string  — command envelope in, response envelope out
//	RequestSnapshot(ctx) string  — snapshot envelope out
//	NewWindow(ctx, reqJSON) string — open a sibling window on an agent
//
// Every window owns its own core.Engine (its own sidecar, seq space, and
// "backend" event channel), so multiple agents run in parallel. Bound
// methods receive the CALLING window via ctx (application.WindowKey) —
// that is the routing key.
type App struct {
	wails      *application.App
	mu         sync.Mutex
	entries    map[uint]*windowEntry
	winCounter int // unique sibling-window names (protected by mu)
}

type windowEntry struct {
	window     application.Window
	engine     *core.Engine
	pollStop   chan struct{}
	detachOnce sync.Once
}

func NewApp(wails *application.App) *App {
	return &App{wails: wails, entries: map[uint]*windowEntry{}}
}

// Bind wires the wails app in after construction (the app is created
// first so it can be listed in wails' Services).
func (a *App) Bind(wails *application.App) {
	a.wails = wails
}

// attach creates and starts the engine for one window. boot is the
// one-shot Bootstrap target (nil for the main window: it restores the
// shared last agent).
func (a *App) attach(w application.Window, boot *core.BootSpec) {
	engine, err := core.NewEngine(core.EngineConfig{
		ExtensionPath: resolveExtensionPath(),
		SelfPath:      selfPath(),
		PickDir:       a.pickDirFor(w),
		Emit:          a.emitTo(w),
		Boot:          boot,
	})
	if err != nil {
		log.Printf("coconut: engine init failed: %v", err)
		return
	}
	entry := &windowEntry{window: w, engine: engine, pollStop: make(chan struct{})}
	// Tear down this window's engine when it closes (macOS maps
	// WindowShouldClose → WindowClosing; the hook fires for user closes;
	// a full app quit is covered by shutdown()).
	w.RegisterHook(events.Common.WindowClosing, func(_ *application.WindowEvent) {
		a.detach(entry)
	})
	go engine.Run(context.Background())
	go a.pollWindowState(w, entry)
	a.mu.Lock()
	a.entries[w.ID()] = entry
	a.mu.Unlock()
}

// detach stops the window's engine and drops the entry. Idempotent.
func (a *App) detach(entry *windowEntry) {
	entry.detachOnce.Do(func() {
		close(entry.pollStop)
		if entry.engine != nil {
			entry.engine.Shutdown()
		}
		a.mu.Lock()
		delete(a.entries, entry.window.ID())
		a.mu.Unlock()
	})
}

func (a *App) entryFor(w application.Window) *windowEntry {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.entries[w.ID()]
}

// shutdown is called when the app is quitting: tear down every window.
func (a *App) shutdown() {
	a.mu.Lock()
	entries := make([]*windowEntry, 0, len(a.entries))
	for _, e := range a.entries {
		entries = append(entries, e)
	}
	a.mu.Unlock()
	for _, e := range entries {
		a.detach(e)
	}
}

// windowFromCtx extracts the calling window from the bound-method ctx.
func windowFromCtx(ctx context.Context) (application.Window, bool) {
	w, ok := ctx.Value(application.WindowKey).(application.Window)
	return w, ok
}

func notReady(commandID string) string {
	b, _ := json.Marshal(protocol.ErrResponse(commandID, "not_ready", "backend not initialized"))
	return string(b)
}

// Command routes a serialized command envelope: manager-level commands
// (window.new, app.version, update.*) are handled here; everything else
// goes to the calling window's engine. Domain errors are reported
// in-envelope; the Go error return is never used for domain failures.
func (a *App) Command(ctx context.Context, reqJSON string) string {
	var head struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	headOK := json.Unmarshal([]byte(reqJSON), &head) == nil
	// app.version is manager-level and window-independent (like window.new
	// it never reaches the engine); it needs no calling window.
	if headOK && head.Name == protocol.CmdAppVersion {
		return a.handleAppVersion(head.ID)
	}
	// update.* is manager-level too (issue #102): handled here BEFORE the
	// window lookup, mirroring handleAppVersion. The update is app-wide —
	// one cache file, one swap, one relaunch — so it never reaches a
	// window's engine or seq space. Dependencies (stamped version,
	// ConfigDir, os.Executable target resolution, browser, quit) are
	// injected into internal/update here.
	if headOK {
		switch head.Name {
		case protocol.CmdUpdateCheck:
			return a.handleUpdateCheck(ctx, head.ID, reqJSON)
		case protocol.CmdUpdateInstall:
			return a.handleUpdateInstall(head.ID, reqJSON)
		case protocol.CmdUpdateOpenRelease:
			return a.handleUpdateOpenRelease(head.ID, reqJSON)
		}
	}
	w, ok := windowFromCtx(ctx)
	if !ok {
		return `{"type":"command_response","ok":false,"error":{"code":"not_ready","message":"no calling window"}}`
	}
	if headOK && head.Name == protocol.CmdWindowNew {
		return a.handleWindowNew(ctx, reqJSON)
	}
	entry := a.entryFor(w)
	if entry == nil {
		return notReady(head.ID)
	}
	return string(entry.engine.HandleCommand([]byte(reqJSON)))
}

// RequestSnapshot returns the calling window's engine snapshot envelope,
// tagged with windowName so the frontend can filter out events sent to
// other windows (v3 broadcasts custom events app-wide; sender = window
// name is the only discriminator).
func (a *App) RequestSnapshot(ctx context.Context) string {
	w, ok := windowFromCtx(ctx)
	if !ok {
		return `{"type":"snapshot","seq":0,"state":{}}`
	}
	entry := a.entryFor(w)
	if entry == nil {
		return `{"type":"snapshot","seq":0,"state":{}}`
	}
	raw := entry.engine.RequestSnapshot()
	var snap map[string]any
	if err := json.Unmarshal(raw, &snap); err != nil {
		return string(raw)
	}
	snap["windowName"] = w.Name()
	b, err := json.Marshal(snap)
	if err != nil {
		return string(raw)
	}
	return string(b)
}

// handleAppVersion (command app.version) reports the stamped binary
// version (ldflags -X main.version; see main.go and package.sh). It is
// manager-level: no calling window or engine is involved.
func (a *App) handleAppVersion(commandID string) string {
	b, _ := json.Marshal(protocol.OKResponse(commandID, protocol.AppVersionPayload{Version: version}))
	return string(b)
}

// ---------------------------------------------------------------------------
// update.* (issue #102 — manager-level, before the window lookup)
// ---------------------------------------------------------------------------

// parseUpdateEnvelope decodes the command head + optional payload of an
// update.* command. A malformed envelope is a not-ready-style error —
// domain failures never travel as Go errors.
func parseUpdateEnvelope(reqJSON string) (commandID string, payload json.RawMessage, errEnv string) {
	var env struct {
		ID string          `json:"id"`
		P  json.RawMessage `json:"payload"`
	}
	if err := json.Unmarshal([]byte(reqJSON), &env); err != nil {
		return "", nil, notReady("")
	}
	return env.ID, env.P, ""
}

// updateErrEnvelope maps an internal/update failure to its in-envelope
// error response (OKResponse/ErrResponse idiom; never a Go error).
func updateErrEnvelope(commandID string, err error) string {
	b, _ := json.Marshal(protocol.ErrResponse(commandID, update.ErrorCode(err), err.Error()))
	return string(b)
}

// handleUpdateCheck (command update.check) runs one update check with
// the dependencies injected from the facade. A strictly-newer result
// also emits the manager-level update.available event (seq 0) to ALL
// open windows; cache-served and failed checks emit nothing.
func (a *App) handleUpdateCheck(ctx context.Context, commandID, reqJSON string) string {
	id, payload, errEnv := parseUpdateEnvelope(reqJSON)
	if errEnv != "" {
		return errEnv
	}
	var req protocol.UpdateCheckRequest
	if len(payload) > 0 {
		if err := json.Unmarshal(payload, &req); err != nil {
			return notReady(id)
		}
	}
	dir, err := core.ConfigDir()
	if err != nil {
		return updateErrEnvelope(id, err)
	}
	result, uerr := update.Check(ctx, update.CheckConfig{
		CurrentVersion: version,
		ConfigDir:      dir,
		Force:          req.Force,
		APIURL:         updateAPIURLOverride(),
	})
	if uerr != nil {
		return updateErrEnvelope(id, uerr)
	}
	resp, _ := json.Marshal(protocol.OKResponse(id, result))
	if result.Available {
		// available implies latest > current; the event payload is the
		// same struct → byte-identical to the response payload.
		a.emitUpdateAvailable(result)
	}
	return string(resp)
}

// handleUpdateInstall (command update.install) downloads, verifies and
// stages the latest signed release, then spawns the detached helper.
// On success the app quits shortly after the response is delivered.
// Any failure responds in-envelope and best-effort opens the release
// page (D9: a user-initiated install never dead-ends).
func (a *App) handleUpdateInstall(commandID, reqJSON string) string {
	id, _, errEnv := parseUpdateEnvelope(reqJSON)
	if errEnv != "" {
		return errEnv
	}
	dir, err := core.ConfigDir()
	if err != nil {
		return updateErrEnvelope(id, err)
	}
	result, uerr := update.Install(context.Background(), update.InstallConfig{
		CurrentVersion: version,
		ConfigDir:      dir,
		Executable:     selfPath(),
		APIURL:         updateAPIURLOverride(),
		// PublicKey is #101's artifact (internal/update/publickey.go):
		// this reference is the honest landing gate on #101.
		PublicKey: update.PublicKey,
	})
	if uerr != nil {
		a.autoOpenReleasePage(dir)
		return updateErrEnvelope(id, uerr)
	}
	resp, _ := json.Marshal(protocol.OKResponse(id, result))
	// Quit AFTER the response is serialized; the short delay keeps the
	// quit from racing the response delivery back to the frontend.
	go func() {
		time.Sleep(250 * time.Millisecond)
		if a.wails != nil {
			a.wails.Quit()
		}
	}()
	return string(resp)
}

// handleUpdateOpenRelease (command update.open_release) is the universal
// fallback (D9): explicit URL → cached release URL → hard-coded
// releases page, opened in the default browser.
func (a *App) handleUpdateOpenRelease(commandID, reqJSON string) string {
	id, payload, errEnv := parseUpdateEnvelope(reqJSON)
	if errEnv != "" {
		return errEnv
	}
	var req protocol.UpdateOpenReleaseRequest
	if len(payload) > 0 {
		if err := json.Unmarshal(payload, &req); err != nil {
			return notReady(id)
		}
	}
	dir, err := core.ConfigDir()
	if err != nil {
		return updateErrEnvelope(id, err)
	}
	url, oerr := update.OpenReleasePage(dir, req.URL, a.openBrowserURL)
	if oerr != nil {
		return updateErrEnvelope(id, oerr)
	}
	b, _ := json.Marshal(protocol.OKResponse(id, map[string]any{"url": url}))
	return string(b)
}

// updateAPIURLOverride redirects the releases/latest endpoint for tests
// (mirroring COCONUT_CONFIG_DIR's dev/test override); empty in
// production → the internal/update default.
func updateAPIURLOverride() string {
	return os.Getenv("COCONUT_UPDATE_API_URL")
}

// openBrowserURL is the browser hook injected into the update package
// (nil wails — e.g. tests — reports an in-envelope failure).
func (a *App) openBrowserURL(url string) error {
	if a.wails == nil {
		return fmt.Errorf("wails app not bound")
	}
	return a.wails.Browser.OpenURL(url)
}

// autoOpenReleasePage is the best-effort, detached fallback opener used
// when a user-initiated install fails: it never blocks or fails the
// erroring command path.
func (a *App) autoOpenReleasePage(configDir string) {
	if a.wails == nil {
		return
	}
	go func() {
		_, _ = update.OpenReleasePage(configDir, "", a.openBrowserURL)
	}()
}

// emitUpdateAvailable broadcasts the manager-level update.available
// backend event (seq 0, outside any engine's seq pipeline) to ALL open
// windows. The frontend applies it by name; the payload is the very
// UpdateCheckResult marshaled in the check response.
func (a *App) emitUpdateAvailable(result protocol.UpdateCheckResult) {
	b, err := json.Marshal(protocol.Event{
		Type:      "event",
		Seq:       0,
		Name:      protocol.EvUpdateAvailable,
		Payload:   result,
		Timestamp: time.Now().UnixMilli(),
	})
	if err != nil {
		log.Printf("coconut: marshal update.available: %v", err)
		return
	}
	// Round-trip through a plain JSON value so the event payload is a
	// native object on the frontend (same as emitTo).
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		log.Printf("coconut: unmarshal update.available: %v", err)
		return
	}
	a.mu.Lock()
	entries := make([]*windowEntry, 0, len(a.entries))
	for _, e := range a.entries {
		entries = append(entries, e)
	}
	a.mu.Unlock()
	for _, e := range entries {
		if e.window != nil {
			e.window.EmitEvent("backend", v)
		}
	}
}

// handleWindowNew (command window.new) opens a sibling window booted to
// the given agent in the given workspace (same or different from the
// caller's). The new window's first session.restore consumes the BootSpec
// instead of the shared last agent.
//
// A fresh payload ({ fresh: true }, issue #106) instead opens a window with
// NOTHING selected: the BootSpec carries Fresh, so session.restore responds
// needsWorkspace (choose-workspace empty state) with no state writes and no
// sidecar. The window title falls back to "coconut" until an agent is chosen.
func (a *App) handleWindowNew(ctx context.Context, reqJSON string) string {
	var env struct {
		ID string          `json:"id"`
		P  json.RawMessage `json:"payload"`
	}
	if err := json.Unmarshal([]byte(reqJSON), &env); err != nil {
		return notReady("")
	}
	var p protocol.WindowNewPayload
	if err := json.Unmarshal(env.P, &p); err != nil {
		return notReady(env.ID)
	}
	boot := core.BootSpec{
		WorkspacePath: p.Workspace,
		AgentSlug:     p.AgentSlug,
		AgentName:     p.AgentName,
		SessionFile:   p.SessionFile,
	}
	if p.Fresh {
		// Blank window (#106): fresh wins — workspace/agent arguments are
		// ignored even if they were sent.
		boot = core.BootSpec{Fresh: true}
	} else if p.Workspace == "" || p.AgentSlug == "" {
		return notReady(env.ID)
	}
	title := p.AgentName
	if p.Fresh || title == "" {
		// Fresh payloads carry no agent: fall back to the plain window title.
		title = "coconut"
	}
	a.mu.Lock()
	a.winCounter++
	name := fmt.Sprintf("win-%d", a.winCounter)
	a.mu.Unlock()
	w := a.wails.Window.NewWithOptions(windowOptions(title, name))
	a.attach(w, &boot)
	b, _ := json.Marshal(protocol.OKResponse(env.ID, map[string]any{"windowId": w.ID()}))
	return string(b)
}

// windowOptions is the shared window chrome (main + sibling windows).
// name must be UNIQUE per window: it is the event sender tag used for
// per-window event filtering on the frontend.
func windowOptions(title, name string) application.WebviewWindowOptions {
	return application.WebviewWindowOptions{
		URL:              "/",
		Name:             name,
		Title:            title,
		Width:            1280,
		Height:           800,
		MinWidth:         200,
		MinHeight:        500,
		BackgroundColour: application.NewRGBA(16, 16, 18, 1), // --bg #101012
		Mac: application.MacWindow{
			TitleBar: application.MacTitleBarHidden,
		},
	}
}

// pollWindowState tracks macOS fullscreen transitions for one window.
// Wails exposes IsFullscreen but emits no change notification, so we poll
// on a timer and forward diffs to the engine (via its inbox) for sequenced
// delivery to the frontend.
func (a *App) pollWindowState(w application.Window, entry *windowEntry) {
	ticker := time.NewTicker(300 * time.Millisecond)
	defer ticker.Stop()
	var last bool
	for {
		select {
		case <-entry.pollStop:
			return
		case <-ticker.C:
			full := w.IsFullscreen()
			if full != last {
				last = full
				entry.engine.SetWindowState(full)
			}
		}
	}
}

// emitTo returns the engine's Emit closure for one window: a single
// ordered "backend" event channel per window (event/stream/error
// envelopes), preserving the engine's seq ordering end to end.
func (a *App) emitTo(w application.Window) func(any) {
	return func(env any) {
		b, err := json.Marshal(env)
		if err != nil {
			log.Printf("coconut: marshal envelope: %v", err)
			return
		}
		// Round-trip through a plain JSON value so the event payload is a
		// native object on the frontend (v3 event callbacks receive
		// {name, data}; data is the structured payload).
		var v any
		if err := json.Unmarshal(b, &v); err != nil {
			log.Printf("coconut: unmarshal envelope: %v", err)
			return
		}
		// v3 semantics: EmitEvent returns TRUE when the event was
		// cancelled by a hook (i.e. delivery failed); false = delivered.
		if w.EmitEvent("backend", v) {
			log.Printf("coconut: emit to window %d was cancelled", w.ID())
		}
	}
}

// pickDirFor returns the native directory-picker closure attached to one
// window.
func (a *App) pickDirFor(w application.Window) func() (string, error) {
	return func() (string, error) {
		dlg := a.wails.Dialog.OpenFile().
			SetTitle("Choose a workspace folder").
			CanChooseDirectories(true).
			CanChooseFiles(false).
			AttachToWindow(w)
		path, err := dlg.PromptForSingleSelection()
		if err != nil {
			return "", err
		}
		return path, nil
	}
}

// selfPath returns the running executable path (best effort).
func selfPath() string {
	p, err := os.Executable()
	if err != nil {
		return ""
	}
	return p
}

// resolveExtensionPath locates pi-extension/coconut.ts:
//  1. COCONUT_EXTENSION env override
//  2. next to the resolved sidecar binary (packaged builds)
//  3. walking up from the executable — covers build/bin/coconut and
//     bin/<name>.dev.app/Contents/MacOS/coconut alike
func resolveExtensionPath() string {
	if p := os.Getenv("COCONUT_EXTENSION"); p != "" {
		return p
	}
	if bin := piadapter.ResolveBinary(selfPath()); bin != "pi" {
		p := filepath.Join(filepath.Dir(bin), "coconut-extension.ts")
		if fileExists(p) {
			return p
		}
	}
	if exe := selfPath(); exe != "" {
		dir := filepath.Dir(exe)
		for i := 0; i < 6; i++ {
			p := filepath.Join(dir, "pi-extension", "coconut.ts")
			if abs, err := filepath.Abs(p); err == nil && fileExists(abs) {
				return abs
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	return "coconut.ts" // last resort; pi will error visibly
}

func fileExists(p string) bool {
	info, err := os.Stat(p)
	return err == nil && !info.IsDir()
}
