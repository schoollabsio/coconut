package core

import (
	"context"
	"os"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/jschool/coconut/internal/piadapter"
	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Injected resolution seams (issue #224).
//
// These tests drive the engine entirely through EngineConfig's
// LaunchSpecBuilder / LoginHelperResolver seams ALONGSIDE the #192
// SidecarFactory / LoginHelperFactory hooks: the concrete piadapter
// resolution+assembly (buildLaunchSpec) and the concrete pilogin
// binary/env resolution are bypassed by sentinel builders/resolvers, so
// the factories are reached with zero env-var reads, zero filesystem
// walks and zero subprocess work — no env overrides, no fakepi fixtures:
// the fakes are pure in-process objects.
// ---------------------------------------------------------------------------

// sentinelSpec is what the injected LaunchSpecBuilder returns: a marker
// spec that the default buildLaunchSpec could never produce (a
// nonexistent binary, an argument pi never accepts, and env entries the
// real assembly never emits). If the factory receives exactly this spec,
// the concrete resolution/assembly path was provably bypassed.
var sentinelSpec = piadapter.LaunchSpec{
	Binary: "/nonexistent/sentinel-pi-binary-do-not-spawn",
	Args:   []string{"-sentinel-flag"},
	Dir:    "/not/the/workspace",
	Env:    []string{"COCONUT_SENTINEL_ENV=1"},
}

const (
	sentinelHelperBinary = "/nonexistent/sentinel-login-helper-do-not-spawn"
	sentinelHelperEnv    = "COCONUT_SENTINEL_HELPER_ENV=1"
)

// TestEngineInjectedSentinelLaunchSpec pins the #224 seam contract: the
// factory receives EXACTLY the spec the injected LaunchSpecBuilder
// returned — not merely Dir == workspace — across the full
// start/restart/stop lifecycle.
func TestEngineInjectedSentinelLaunchSpec(t *testing.T) {
	workspace := t.TempDir()
	first := newFakeSidecar()
	second := newFakeSidecar()

	var mu sync.Mutex
	var builderCalls int
	var builderSessionDirs []string
	var specs []piadapter.LaunchSpec
	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{
		ConfigDir: t.TempDir(),
		Emit:      collector.emit,
		Updater:   noopUpdater{},
		// Resolution seam: a sentinel builder that ignores cfg/settings and
		// never consults the concrete piadapter resolution/assembly.
		LaunchSpecBuilder: func(_ EngineConfig, _ Settings, _ string, _ string, _ string, sessionDir string) piadapter.LaunchSpec {
			mu.Lock()
			builderCalls++
			builderSessionDirs = append(builderSessionDirs, sessionDir)
			mu.Unlock()
			return sentinelSpec
		},
		// Construction seam (#192, signature unchanged): records the spec.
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

	// 1. workspace.set → sidecar start: the factory must receive the exact
	// sentinel spec (byte-for-byte), proving buildLaunchSpec never ran.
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
	if builderCalls != 1 {
		mu.Unlock()
		t.Fatalf("LaunchSpecBuilder calls = %d, want 1", builderCalls)
	}
	if builderSessionDirs[0] == "" {
		mu.Unlock()
		t.Fatal("LaunchSpecBuilder received an empty sessionDir")
	}
	if len(specs) != 1 || !reflect.DeepEqual(specs[0], sentinelSpec) {
		mu.Unlock()
		t.Fatalf("factory did not receive the sentinel launch spec verbatim: %+v", specs)
	}
	mu.Unlock()

	// 2. Unexpected exit → automatic restart: the resolver runs again and
	// the factory again receives the exact sentinel spec.
	first.Close()
	deadline := time.Now().Add(10 * time.Second)
	for {
		mu.Lock()
		n := len(specs)
		mu.Unlock()
		if n >= 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("restart never reached the injected factory")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !second.hasCommand("get_state") {
		t.Fatal("restart did not go through the injected factory")
	}
	mu.Lock()
	if builderCalls != 2 {
		mu.Unlock()
		t.Fatalf("LaunchSpecBuilder calls after restart = %d, want 2", builderCalls)
	}
	if !reflect.DeepEqual(specs[1], sentinelSpec) {
		mu.Unlock()
		t.Fatalf("restart did not receive the sentinel launch spec verbatim: %+v", specs[1])
	}
	mu.Unlock()

	// 3. Graceful shutdown: the injected client is closed via the #192
	// Stop contract — no kill path, no subprocess.
	engine.Shutdown()
	if !second.isClosed() {
		t.Fatal("shutdown did not close the injected sidecar")
	}
}

// TestEngineInjectedSentinelLoginHelperResolution pins the #224 seam
// contract for the login helper: the factory receives EXACTLY the binary
// and env the injected LoginHelperResolver returned — the concrete
// pilogin resolution never ran.
func TestEngineInjectedSentinelLoginHelperResolution(t *testing.T) {
	helper := newFakeLoginHelper()

	var mu sync.Mutex
	var resolverCalls int
	var binaries []string
	var envs [][]string
	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{
		ConfigDir: t.TempDir(),
		Emit:      collector.emit,
		Updater:   noopUpdater{},
		// Resolution seam: a sentinel resolver that never consults the
		// concrete pilogin binary/env resolution.
		LoginHelperResolver: func(_ EngineConfig) (string, []string) {
			mu.Lock()
			resolverCalls++
			mu.Unlock()
			return sentinelHelperBinary, []string{sentinelHelperEnv}
		},
		// Construction seam (#192, signature unchanged): records its inputs.
		LoginHelperFactory: func(binary string, env []string) (LoginHelperClient, *os.Process, error) {
			mu.Lock()
			binaries = append(binaries, binary)
			envs = append(envs, env)
			mu.Unlock()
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

	mu.Lock()
	if resolverCalls != 1 {
		mu.Unlock()
		t.Fatalf("LoginHelperResolver calls = %d, want 1", resolverCalls)
	}
	if len(binaries) != 1 || binaries[0] != sentinelHelperBinary {
		mu.Unlock()
		t.Fatalf("factory did not receive the sentinel binary: %v", binaries)
	}
	if len(envs) != 1 || len(envs[0]) != 1 || envs[0][0] != sentinelHelperEnv {
		mu.Unlock()
		t.Fatalf("factory did not receive the sentinel env verbatim: %v", envs)
	}
	mu.Unlock()

	engine.Shutdown()
	if !helper.isClosed() {
		t.Fatal("shutdown did not close the injected login helper")
	}
}

// TestEngineFullyInjectedLifecycle drives the engine through the fully
// injected path — both #192 factories AND both #224 resolution seams —
// across start → unexpected restart → login-helper round trip → shutdown,
// with sentinel specs proving the concrete piadapter/pilogin
// resolution/assembly was bypassed on every leg of the lifecycle.
func TestEngineFullyInjectedLifecycle(t *testing.T) {
	workspace := t.TempDir()
	first := newFakeSidecar()
	second := newFakeSidecar()
	helper := newFakeLoginHelper()

	var mu sync.Mutex
	var specs []piadapter.LaunchSpec
	var helperBinaries []string
	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{
		ConfigDir: t.TempDir(),
		Emit:      collector.emit,
		Updater:   noopUpdater{},
		LaunchSpecBuilder: func(_ EngineConfig, _ Settings, _ string, _ string, _ string, _ string) piadapter.LaunchSpec {
			return sentinelSpec
		},
		SidecarFactory: func(spec piadapter.LaunchSpec) (SidecarClient, *os.Process, error) {
			mu.Lock()
			specs = append(specs, spec)
			n := len(specs)
			mu.Unlock()
			if n == 1 {
				return first, nil, nil
			}
			return second, nil, nil
		},
		LoginHelperResolver: func(_ EngineConfig) (string, []string) {
			return sentinelHelperBinary, []string{sentinelHelperEnv}
		},
		LoginHelperFactory: func(binary string, _ []string) (LoginHelperClient, *os.Process, error) {
			mu.Lock()
			helperBinaries = append(helperBinaries, binary)
			mu.Unlock()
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

	// Start leg.
	resp := sendCommand(t, engine, protocol.CmdWorkspaceSet, map[string]any{"path": workspace})
	if !resp.OK {
		t.Fatalf("workspace.set failed: %+v", resp.Error)
	}
	if _, ok := collector.waitFor(t, 10*time.Second, "session.restored", isEvent(protocol.EvSessionRestored)); !ok {
		t.Fatal("session.restored never emitted")
	}

	// Restart leg: unexpected exit → automatic restart through the same
	// seams, again with the sentinel spec.
	first.Close()
	deadline := time.Now().Add(10 * time.Second)
	for !second.hasCommand("get_state") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !second.hasCommand("get_state") {
		t.Fatal("restart did not go through the injected factory")
	}
	mu.Lock()
	if len(specs) != 2 {
		mu.Unlock()
		t.Fatalf("sidecar factory calls = %d, want 2", len(specs))
	}
	if !reflect.DeepEqual(specs[0], sentinelSpec) || !reflect.DeepEqual(specs[1], sentinelSpec) {
		mu.Unlock()
		t.Fatalf("factory did not receive the sentinel launch spec verbatim: %+v", specs)
	}
	mu.Unlock()

	// Login-helper leg: the sentinel binary/env reach the factory.
	resp = sendCommand(t, engine, protocol.CmdAuthStatus, map[string]any{})
	if !resp.OK {
		t.Fatalf("auth.status failed: %+v", resp.Error)
	}
	if !helper.hasCommand("status") {
		t.Fatalf("fake login helper did not receive the status command: %v", helper.commands)
	}
	mu.Lock()
	if len(helperBinaries) != 1 || helperBinaries[0] != sentinelHelperBinary {
		mu.Unlock()
		t.Fatalf("login helper factory did not receive the sentinel binary: %v", helperBinaries)
	}
	mu.Unlock()

	// Stop leg: both injected clients are closed, no subprocess anywhere.
	engine.Shutdown()
	if !second.isClosed() {
		t.Fatal("shutdown did not close the injected sidecar")
	}
	if !helper.isClosed() {
		t.Fatal("shutdown did not close the injected login helper")
	}
}