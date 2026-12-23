package core

import (
	"context"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jschool/coconut/internal/piadapter"
	"github.com/jschool/coconut/internal/pilogin"
	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Injected in-process client fakes (issue #192).
//
// These tests drive the engine entirely through EngineConfig's
// SidecarFactory / LoginHelperFactory seams: no env-var binary
// overrides, no `go build`, no subprocess — the fakes are pure
// in-process objects that satisfy the core package's client interfaces.
// ---------------------------------------------------------------------------

var (
	_ SidecarClient     = (*fakeSidecar)(nil)
	_ LoginHelperClient = (*fakeLoginHelper)(nil)
)

// fakeSidecar is an in-process SidecarClient. It answers the two
// post-start RPCs the engine issues on boot (get_state, get_messages)
// and records every command it receives.
type fakeSidecar struct {
	mu       sync.Mutex
	commands []string
	closed   bool

	events chan piadapter.Event
	exited chan struct{}
	once   sync.Once
}

func newFakeSidecar() *fakeSidecar {
	return &fakeSidecar{
		events: make(chan piadapter.Event, 16),
		exited: make(chan struct{}),
	}
}

func (f *fakeSidecar) Command(_ context.Context, name string, _ map[string]any) (piadapter.Response, error) {
	f.mu.Lock()
	f.commands = append(f.commands, name)
	f.mu.Unlock()
	var data string
	switch name {
	case "get_state":
		data = `{"sessionFile":"","sessionName":"Fake Agent"}`
	case "get_messages":
		data = `{"messages":[]}`
	default:
		data = `{}`
	}
	return piadapter.Response{Command: name, Success: true, Data: []byte(data)}, nil
}

func (f *fakeSidecar) Send(map[string]any) error { return nil }

func (f *fakeSidecar) Events() <-chan piadapter.Event { return f.events }

func (f *fakeSidecar) Exited() <-chan struct{} { return f.exited }

func (f *fakeSidecar) ExitErr() error { return nil }

func (f *fakeSidecar) Close() error {
	f.once.Do(func() {
		f.mu.Lock()
		f.closed = true
		f.mu.Unlock()
		close(f.events)
		close(f.exited)
	})
	return nil
}

func (f *fakeSidecar) WaitForExit(timeout time.Duration) bool {
	select {
	case <-f.exited:
		return true
	case <-time.After(timeout):
		return false
	}
}

func (f *fakeSidecar) hasCommand(name string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.commands {
		if c == name {
			return true
		}
	}
	return false
}

func (f *fakeSidecar) isClosed() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.closed
}

// TestEngineInjectedFakeSidecar drives the engine's full sidecar
// lifecycle through the EngineConfig.SidecarFactory seam: start
// (workspace.set → session.restored), unexpected exit → automatic
// restart through the same seam, the onSidecarGone identity guard against
// a replaced client, and graceful shutdown (Close → WaitForExit) without
// any subprocess.
func TestEngineInjectedFakeSidecar(t *testing.T) {
	workspace := t.TempDir()
	first := newFakeSidecar()
	second := newFakeSidecar()

	var mu sync.Mutex
	var specs []piadapter.LaunchSpec
	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{
		ConfigDir: t.TempDir(),
		Emit:      collector.emit,
		Updater: noopUpdater{},
		SidecarFactory: func(spec piadapter.LaunchSpec) (SidecarClient, *os.Process, error) {
			mu.Lock()
			n := len(specs)
			specs = append(specs, spec)
			mu.Unlock()
			if n == 0 {
				return first, nil, nil
			}
			return second, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go engine.Run(ctx)
	defer engine.Shutdown()

	// 1. workspace.set starts the sidecar through the injected factory.
	resp := sendCommand(t, engine, protocol.CmdWorkspaceSet, map[string]any{"path": workspace})
	if !resp.OK {
		t.Fatalf("workspace.set failed: %+v", resp.Error)
	}
	if _, ok := collector.waitFor(t, 10*time.Second, "session.restored", isEvent(protocol.EvSessionRestored)); !ok {
		t.Fatal("session.restored never emitted")
	}
	if !first.hasCommand("get_state") || !first.hasCommand("get_messages") {
		t.Fatalf("fake sidecar did not receive the boot RPCs: %v", first.commands)
	}
	mu.Lock()
	if len(specs) != 1 || specs[0].Dir != workspace {
		mu.Unlock()
		t.Fatalf("factory did not receive the assembled launch spec: %+v", specs)
	}
	mu.Unlock()

	// 2. Unexpected exit of the CURRENT sidecar → sidecar.lost + automatic
	// restart through the same seam (a second factory call).
	first.Close()
	if _, ok := collector.waitFor(t, 10*time.Second, "agent.sidecar.lost", isEvent(protocol.EvSidecarLost)); !ok {
		t.Fatal("agent.sidecar.lost never emitted after fake sidecar exit")
	}
	deadline := time.Now().Add(10 * time.Second)
	for !second.hasCommand("get_state") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !second.hasCommand("get_state") {
		t.Fatal("restart did not go through the injected factory")
	}

	// 3. Identity guard: an exit record for the REPLACED (first) client must
	// never trigger another restart — interface comparison keeps the
	// *piadapter.Client pointer semantics the guard was written against.
	engine.inbox <- piGoneInput{client: first, err: nil}
	time.Sleep(100 * time.Millisecond) // let the actor drain the injected input
	mu.Lock()
	factoryCalls := len(specs)
	mu.Unlock()
	if factoryCalls != 2 {
		t.Fatalf("stale piGoneInput triggered a restart: factory calls = %d, want 2", factoryCalls)
	}

	// 4. Graceful shutdown: stopSidecarLocked's Close → WaitForExit path
	// runs against the fake (no process handle to kill).
	engine.Shutdown()
	if !second.isClosed() {
		t.Fatal("shutdown did not close the injected sidecar")
	}
}

// fakeLoginHelper is an in-process LoginHelperClient answering "status"
// with an empty credential listing.
type fakeLoginHelper struct {
	mu       sync.Mutex
	commands []string
	closed   bool

	events chan pilogin.Event
	exited chan struct{}
	once   sync.Once
}

func newFakeLoginHelper() *fakeLoginHelper {
	return &fakeLoginHelper{
		events: make(chan pilogin.Event, 16),
		exited: make(chan struct{}),
	}
}

func (f *fakeLoginHelper) CommandID(_ context.Context, _, name string, _ map[string]any) (pilogin.Response, error) {
	f.mu.Lock()
	f.commands = append(f.commands, name)
	f.mu.Unlock()
	switch name {
	case "status":
		return pilogin.Response{
			Type: "status_result",
			OK:   true,
			Raw:  []byte(`{"providers":[],"credentials":[]}`),
		}, nil
	default:
		return pilogin.Response{Type: "ack", OK: true}, nil
	}
}

func (f *fakeLoginHelper) Send(map[string]any) error { return nil }

func (f *fakeLoginHelper) Events() <-chan pilogin.Event { return f.events }

func (f *fakeLoginHelper) Exited() <-chan struct{} { return f.exited }

func (f *fakeLoginHelper) ExitErr() error { return nil }

func (f *fakeLoginHelper) Close() error {
	f.once.Do(func() {
		f.mu.Lock()
		f.closed = true
		f.mu.Unlock()
		close(f.events)
		close(f.exited)
	})
	return nil
}

func (f *fakeLoginHelper) hasCommand(name string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.commands {
		if c == name {
			return true
		}
	}
	return false
}

func (f *fakeLoginHelper) isClosed() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.closed
}

// TestEngineInjectedFakeLoginHelper drives an auth.status round trip
// through the EngineConfig.LoginHelperFactory seam — only the
// (subprocess-free) binary/env resolution runs, and no subprocess is
// spawned.
func TestEngineInjectedFakeLoginHelper(t *testing.T) {
	helper := newFakeLoginHelper()
	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{
		ConfigDir: t.TempDir(),
		Emit:      collector.emit,
		Updater:            noopUpdater{},
		LoginHelperFactory: func(binary string, env []string) (LoginHelperClient, *os.Process, error) {
			return helper, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go engine.Run(ctx)
	defer engine.Shutdown()

	resp := sendCommand(t, engine, protocol.CmdAuthStatus, map[string]any{})
	if !resp.OK {
		t.Fatalf("auth.status failed: %+v", resp.Error)
	}
	if !helper.hasCommand("status") {
		t.Fatalf("fake login helper did not receive the status command: %v", helper.commands)
	}

	engine.Shutdown()
	if !helper.isClosed() {
		t.Fatal("shutdown did not close the injected login helper")
	}
}
