//go:build darwin

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"time"

	"github.com/jschool/coconut/internal/protocol"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// menuActionTimeout bounds the engine calls made from menu callbacks.
// A detached/shut-down engine can leave a HandleCommand/RequestSnapshot
// response channel unread; the menu goroutine must not hang on it. The
// entry fetch under lock is the primary guard — this is belt-and-braces
// (see issue #110).
const menuActionTimeout = 2 * time.Second

// installApplicationMenu replaces wails' DefaultApplicationMenu with a
// custom macOS menu bar (issue #110): the built-in App/Edit/View/Window/
// Help roles are preserved, and the File menu gains New Window (⌘N),
// New Session (⌘⇧N) and Settings (⌘,) above the built-in Close Window.
// The App menu title comes from options.Name at build time, so the
// menu-bar app name flows through unchanged (#109 stays separate).
//
// Called once after the app and windows exist, before Run(). macOS-only
// (this file is darwin-gated; other platforms keep the default menu via
// menu_other.go).
func (a *App) installApplicationMenu() {
	menu := application.NewMenu()
	menu.AddRole(application.AppMenu)

	// File: custom items first, then the built-in Close Window role so
	// ⌘W / performClose: keeps working exactly as in the default menu.
	file := menu.AddSubmenu("File")
	file.Add("New Window").
		SetAccelerator("CmdOrCtrl+N").
		OnClick(func(*application.Context) { a.menuNewWindow() })
	file.Add("New Session").
		SetAccelerator("CmdOrCtrl+Shift+N").
		OnClick(func(*application.Context) { a.menuNewSession() })
	file.AddSeparator()
	file.Add("Settings").
		SetAccelerator("CmdOrCtrl+,").
		OnClick(func(*application.Context) { a.menuOpenSettings() })
	file.AddSeparator()
	file.AddRole(application.CloseWindow)

	menu.AddRole(application.EditMenu)
	menu.AddRole(application.ViewMenu)
	menu.AddRole(application.WindowMenu)
	menu.AddRole(application.HelpMenu)

	// Menu callbacks run on wails' own goroutine (handleClick spawns one)
	// and target the FOCUSED window (Window.Current() — the same pattern
	// as wails' built-in roles). No focus bookkeeping: the OS owns focus.
	a.wails.Menu.SetApplicationMenu(menu)
}

// menuNewWindow (File ▸ New Window, ⌘N) opens a sibling window booted to
// the focused window's current workspace + agent — the same semantics as
// the agent picker's "open in new window". It synthesizes the window.new
// command envelope and reuses handleWindowNew (create/attach/BootSpec),
// so there is no protocol change. Blank-window opening is #106, not here.
func (a *App) menuNewWindow() {
	w := a.wails.Window.Current()
	if w == nil {
		log.Printf("coconut: menu New Window: no focused window")
		return
	}
	entry := a.entryFor(w)
	if entry == nil {
		log.Printf("coconut: menu New Window: window %d has no engine", w.ID())
		return
	}
	var snap protocol.Snapshot
	var raw []byte
	if !withMenuTimeout("New Window snapshot", func() {
		raw = entry.engine.RequestSnapshot()
		if err := json.Unmarshal(raw, &snap); err != nil {
			log.Printf("coconut: menu New Window: snapshot parse failed: %v", err)
		}
	}) {
		return
	}
	workspace := snap.State.Workspace.Path
	agentSlug := snap.State.AgentSlug
	if workspace == "" || agentSlug == "" {
		return // no workspace/agent yet — silent no-op (matches the picker)
	}
	payload, err := json.Marshal(protocol.WindowNewPayload{
		Workspace: workspace,
		AgentSlug: agentSlug,
		AgentName: snap.State.AgentName,
	})
	if err != nil {
		log.Printf("coconut: menu New Window: payload marshal failed: %v", err)
		return
	}
	env, err := json.Marshal(protocol.Command{
		Type:    "command",
		ID:      fmt.Sprintf("menu-new-window-%d", time.Now().UnixNano()),
		Name:    protocol.CmdWindowNew,
		Payload: payload,
	})
	if err != nil {
		log.Printf("coconut: menu New Window: envelope marshal failed: %v", err)
		return
	}
	a.handleWindowNew(context.Background(), string(env))
}

// menuNewSession (File ▸ New Session, ⌘⇧N) starts a new underlying pi
// session for the focused window's engine — the exact payload-free
// agent.reset command the header "New session" button sends (same actor
// path; old transcript kept on disk). Fire-and-forget: domain failures
// (e.g. pi_not_running) are logged, like the header button today.
func (a *App) menuNewSession() {
	w := a.wails.Window.Current()
	if w == nil {
		log.Printf("coconut: menu New Session: no focused window")
		return
	}
	entry := a.entryFor(w)
	if entry == nil {
		log.Printf("coconut: menu New Session: window %d has no engine", w.ID())
		return
	}
	env, err := json.Marshal(protocol.Command{
		Type: "command",
		ID:   fmt.Sprintf("menu-new-session-%d", time.Now().UnixNano()),
		Name: protocol.CmdAgentReset,
	})
	if err != nil {
		log.Printf("coconut: menu New Session: envelope marshal failed: %v", err)
		return
	}
	var resp []byte
	withMenuTimeout("New Session", func() {
		// Menu callbacks have no request context (unlike the frontend's
		// command envelopes) — same convention as menuNewWindow's
		// handleWindowNew(context.Background(), ...). The ctx is only
		// threaded through to the engine's HandleCommand(ctx, raw).
		resp = entry.engine.HandleCommand(context.Background(), env)
		var cr protocol.CommandResponse
		if json.Unmarshal(resp, &cr) == nil && !cr.OK && cr.Error != nil {
			log.Printf("coconut: menu New Session: %s: %s", cr.Error.Code, cr.Error.Message)
		}
	})
}

// menuOpenSettings (File ▸ Settings, ⌘,) opens the settings modal in the
// focused window via a targeted plain wails UI event. settings.open is
// UI-transient — NOT a domain envelope: it bypasses the "backend" channel
// and the seq/ordering machinery, so no protocol/Cmd/Ev change is needed.
// The frontend listener filters by sender (like the backend channel) and
// calls store.setSettingsOpen(true) — the same path as the header gear.
// Idempotent: always open, never toggle; the modal's Esc handling is
// untouched.
func (a *App) menuOpenSettings() {
	w := a.wails.Window.Current()
	if w == nil {
		log.Printf("coconut: menu Settings: no focused window")
		return
	}
	// v3 semantics: EmitEvent returns TRUE when the event was cancelled
	// by a hook (delivery failed); false = delivered.
	if w.EmitEvent("settings.open", nil) {
		log.Printf("coconut: menu Settings: emit to window %d was cancelled", w.ID())
	}
}

// withMenuTimeout runs fn on a helper goroutine and gives up after
// menuActionTimeout (best-effort guard against a detached engine that
// never answers). The respond channels are buffered, so a late answer
// cannot wedge the helper goroutine again once the actor drains it.
func withMenuTimeout(what string, fn func()) bool {
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	select {
	case <-done:
		return true
	case <-time.After(menuActionTimeout):
		log.Printf("coconut: menu %s: engine did not respond in %s", what, menuActionTimeout)
		return false
	}
}
