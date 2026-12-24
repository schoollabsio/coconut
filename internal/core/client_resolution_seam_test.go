package core

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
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
//
// The failure paths are covered too: the seam signatures carry NO error
// return, so a resolution failure (an empty binary, a zero-value spec)
// reaches the #192 construction seam verbatim and surfaces through the
// command channels (pi_start_failed / helper_failed).
// ---------------------------------------------------------------------------

// newSentinelSpec is what the injected LaunchSpecBuilder returns: a
// marker spec that the default buildLaunchSpec could never produce (a
// nonexistent binary, an argument pi never accepts, and env entries the
// real assembly never emits). If the factory receives exactly this spec,
// the concrete resolution/assembly path was provably bypassed.
//
// Each call returns a FRESH struct with fresh slices, so a factory that
// mutates (or merely retains) the spec can never corrupt what a later
// call to the builder returns.
func newSentinelSpec() piadapter.LaunchSpec {
	return piadapter.LaunchSpec{
		Binary: "/nonexistent/sentinel-pi-binary-do-not-spawn",
		Args:   []string{"-sentinel-flag"},
		Dir:    "/not/the/workspace",
		Env:    []string{"COCONUT_SENTINEL_ENV=1"},
	}
}

const (
	sentinelHelperBinary = "/nonexistent/sentinel-login-helper-do-not-spawn"
	sentinelHelperEnv    = "COCONUT_SENTINEL_HELPER_ENV=1"
)

// envHas reports whether the KEY=VALUE pair appears in the env slice.
func envHas(env []string, kv string) bool {
	for _, e := range env {
		if e == kv {
			return true
		}
	}
	return false
}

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
			return newSentinelSpec()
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
	if len(specs) != 1 || !reflect.DeepEqual(specs[0], newSentinelSpec()) {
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
	if !reflect.DeepEqual(specs[1], newSentinelSpec()) {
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
			return newSentinelSpec()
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
	if !reflect.DeepEqual(specs[0], newSentinelSpec()) || !reflect.DeepEqual(specs[1], newSentinelSpec()) {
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

// TestEngineNilSeamsFallBackToDefaultWiring pins the fallback half of
// the #224 contract: with no LaunchSpecBuilder / LoginHelperResolver
// injected, the engine uses the default production wiring (buildLaunchSpec
// and defaultLoginHelperResolver in this package) and feeds its result
// verbatim into the #192 construction seam.
func TestEngineNilSeamsFallBackToDefaultWiring(t *testing.T) {
	configDir := t.TempDir()
	workspace := t.TempDir()

	// Route the default buildLaunchSpec through the fakepi dev seam: the
	// files never need to exist — the injected factories below only
	// record the assembled inputs, no subprocess is ever launched.
	fakePiBinary := filepath.Join(t.TempDir(), "fakepi")
	t.Setenv("COCONUT_PI_BINARY", fakePiBinary)
	helperBinary := filepath.Join(t.TempDir(), "coconut-login")
	t.Setenv("COCONUT_LOGIN_HELPER", helperBinary)

	var mu sync.Mutex
	var specs []piadapter.LaunchSpec
	var helperBinaries []string
	var helperEnvs [][]string

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{
		ConfigDir: configDir,
		Emit:      collector.emit,
		Updater:   noopUpdater{},
		// No LaunchSpecBuilder / LoginHelperResolver: the default wiring
		// must run for both legs.
		SidecarFactory: func(spec piadapter.LaunchSpec) (SidecarClient, *os.Process, error) {
			mu.Lock()
			specs = append(specs, spec)
			mu.Unlock()
			return newFakeSidecar(), nil, nil
		},
		LoginHelperFactory: func(binary string, env []string) (LoginHelperClient, *os.Process, error) {
			mu.Lock()
			helperBinaries = append(helperBinaries, binary)
			helperEnvs = append(helperEnvs, env)
			mu.Unlock()
			return newFakeLoginHelper(), nil, nil
		},
	})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go engine.Run(ctx)
	defer engine.Shutdown()

	// Sidecar leg: the default buildLaunchSpec (fakepi branch, forced by
	// the COCONUT_PI_BINARY override) assembled the spec the factory
	// received.
	resp := sendCommand(t, engine, protocol.CmdWorkspaceSet, map[string]any{"path": workspace})
	if !resp.OK {
		t.Fatalf("workspace.set failed: %+v", resp.Error)
	}
	if _, ok := collector.waitFor(t, 10*time.Second, "session.restored", isEvent(protocol.EvSessionRestored)); !ok {
		t.Fatal("session.restored never emitted")
	}
	envFile, err := AgentEnvFile(configDir, workspace, "primary")
	if err != nil {
		t.Fatalf("AgentEnvFile: %v", err)
	}
	mu.Lock()
	if len(specs) != 1 {
		mu.Unlock()
		t.Fatalf("sidecar factory calls = %d, want 1", len(specs))
	}
	spec := specs[0]
	if spec.Binary != fakePiBinary {
		mu.Unlock()
		t.Fatalf("default wiring used binary %q, want the COCONUT_PI_BINARY override %q", spec.Binary, fakePiBinary)
	}
	if spec.Dir != workspace {
		mu.Unlock()
		t.Fatalf("default wiring used dir %q, want the workspace %q", spec.Dir, workspace)
	}
	if !envHas(spec.Env, "COCONUT_AGENT_ENV="+envFile) {
		mu.Unlock()
		t.Fatalf("default wiring did not emit the per-agent env file entry %q: %v", "COCONUT_AGENT_ENV="+envFile, spec.Env)
	}
	sessionDir := sessionsDirFor(workspace, "primary")
	if !envHas(spec.Env, "COCONUT_FAKEPI_TRANSCRIPT_DIR="+sessionDir) {
		mu.Unlock()
		t.Fatalf("default wiring did not emit the fakepi transcript-dir entry for %q: %v", sessionDir, spec.Env)
	}
	mu.Unlock()

	// Login-helper leg: the default resolver honored the COCONUT_LOGIN_HELPER
	// override and injected the shared agent dir, and the factory received
	// that binary/env verbatim.
	resp = sendCommand(t, engine, protocol.CmdAuthStatus, map[string]any{})
	if !resp.OK {
		t.Fatalf("auth.status failed: %+v", resp.Error)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(helperBinaries) != 1 {
		t.Fatalf("login helper factory calls = %d, want 1", len(helperBinaries))
	}
	if helperBinaries[0] != helperBinary {
		t.Fatalf("default wiring used binary %q, want the COCONUT_LOGIN_HELPER override %q", helperBinaries[0], helperBinary)
	}
	if !envHas(helperEnvs[0], "COCONUT_AGENT_DIR="+filepath.Join(configDir, "agent")) {
		t.Fatalf("default wiring did not inject COCONUT_AGENT_DIR for %q: %v", filepath.Join(configDir, "agent"), helperEnvs[0])
	}
}

// TestEngineSeamFactoryErrorPropagates pins the failure-propagation
// contract of the #224 seams: when the injected builder/resolver ran and
// the #192 construction seam then fails, the failure surfaces through
// the command channel — pi_start_failed on the sidecar leg,
// helper_failed on the login-helper leg — since the resolution seams
// themselves have no error return to report through.
func TestEngineSeamFactoryErrorPropagates(t *testing.T) {
	workspace := t.TempDir()
	factoryErr := errors.New("sentinel factory failure")

	// Sidecar leg: the builder ran (its spec reached the factory), the
	// factory failed, and the failure surfaced on the command response.
	var sidecarSpecs []piadapter.LaunchSpec
	collector := &envelopeCollector{}
	sidecarEngine, err := NewEngine(EngineConfig{
		ConfigDir: t.TempDir(),
		Emit:      collector.emit,
		Updater:   noopUpdater{},
		LaunchSpecBuilder: func(_ EngineConfig, _ Settings, _ string, _ string, _ string, _ string) piadapter.LaunchSpec {
			return newSentinelSpec()
		},
		SidecarFactory: func(spec piadapter.LaunchSpec) (SidecarClient, *os.Process, error) {
			sidecarSpecs = append(sidecarSpecs, spec)
			return nil, nil, factoryErr
		},
	})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go sidecarEngine.Run(ctx)
	defer sidecarEngine.Shutdown()

	resp := sendCommand(t, sidecarEngine, protocol.CmdWorkspaceSet, map[string]any{"path": workspace})
	if resp.OK {
		t.Fatal("workspace.set succeeded despite the sidecar factory failure")
	}
	if resp.Error == nil || resp.Error.Code != "pi_start_failed" {
		t.Fatalf("workspace.set error = %+v, want code pi_start_failed", resp.Error)
	}
	if !strings.Contains(resp.Error.Message, "sentinel factory failure") {
		t.Fatalf("workspace.set error message %q does not carry the factory failure", resp.Error.Message)
	}
	if len(sidecarSpecs) != 1 || !reflect.DeepEqual(sidecarSpecs[0], newSentinelSpec()) {
		t.Fatalf("sidecar factory did not receive the sentinel spec verbatim: %+v", sidecarSpecs)
	}

	// Login-helper leg: the resolver ran (its binary/env reached the
	// factory), the factory failed, and startLoginHelperLocked's error
	// surfaced as helper_failed on the command response.
	var helperBinaries []string
	helperEngine, err := NewEngine(EngineConfig{
		ConfigDir: t.TempDir(),
		Emit:      collector.emit,
		Updater:   noopUpdater{},
		LoginHelperResolver: func(_ EngineConfig) (string, []string) {
			return sentinelHelperBinary, []string{sentinelHelperEnv}
		},
		LoginHelperFactory: func(binary string, _ []string) (LoginHelperClient, *os.Process, error) {
			helperBinaries = append(helperBinaries, binary)
			return nil, nil, factoryErr
		},
	})
	if err != nil {
		t.Fatalf("NewEngine (helper): %v", err)
	}
	hctx, hcancel := context.WithCancel(context.Background())
	defer hcancel()
	go helperEngine.Run(hctx)
	defer helperEngine.Shutdown()

	resp = sendCommand(t, helperEngine, protocol.CmdAuthStatus, map[string]any{})
	if resp.OK {
		t.Fatal("auth.status succeeded despite the login-helper factory failure")
	}
	if resp.Error == nil || resp.Error.Code != "helper_failed" {
		t.Fatalf("auth.status error = %+v, want code helper_failed", resp.Error)
	}
	if !strings.Contains(resp.Error.Message, "sentinel factory failure") {
		t.Fatalf("auth.status error message %q does not carry the factory failure", resp.Error.Message)
	}
	if len(helperBinaries) != 1 || helperBinaries[0] != sentinelHelperBinary {
		t.Fatalf("login helper factory did not receive the sentinel binary: %v", helperBinaries)
	}
}

// TestEngineSeamZeroValueResolution pins the behavior when an injected
// resolution seam returns a zero-value result. The #224 seam signatures
// carry NO error return, so the engine cannot reject an empty binary at
// resolution time: the zero value reaches the construction seam
// verbatim, and the construction failure (simulated there, exactly as
// the real default factory fails on an empty binary) is what surfaces
// to the caller.
func TestEngineSeamZeroValueResolution(t *testing.T) {
	workspace := t.TempDir()
	zeroBinaries := make(chan string, 2)

	// The factories behave like the real ones: an empty binary cannot
	// be launched, so construction fails.
	newClient := func(binary string) (SidecarClient, *os.Process, error) {
		if binary == "" {
			return nil, nil, errors.New("exec: no command")
		}
		return newFakeSidecar(), nil, nil
	}
	newHelper := func(binary string) (LoginHelperClient, *os.Process, error) {
		if binary == "" {
			return nil, nil, errors.New("exec: no command")
		}
		return newFakeLoginHelper(), nil, nil
	}

	collector := &envelopeCollector{}
	engine, err := NewEngine(EngineConfig{
		ConfigDir: t.TempDir(),
		Emit:      collector.emit,
		Updater:   noopUpdater{},
		// Resolution seams: both return zero values (empty binary, nil
		// env / zero-value spec).
		LaunchSpecBuilder: func(_ EngineConfig, _ Settings, _ string, _ string, _ string, _ string) piadapter.LaunchSpec {
			return piadapter.LaunchSpec{}
		},
		SidecarFactory: func(spec piadapter.LaunchSpec) (SidecarClient, *os.Process, error) {
			zeroBinaries <- spec.Binary
			return newClient(spec.Binary)
		},
		LoginHelperResolver: func(_ EngineConfig) (string, []string) {
			return "", nil
		},
		LoginHelperFactory: func(binary string, env []string) (LoginHelperClient, *os.Process, error) {
			if binary == "" && env != nil {
				t.Errorf("login helper factory received non-nil env %v with an empty binary", env)
			}
			zeroBinaries <- binary
			return newHelper(binary)
		},
	})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go engine.Run(ctx)
	defer engine.Shutdown()

	// Sidecar leg: the zero-value spec reached the construction seam
	// verbatim, and the construction failure surfaced as pi_start_failed.
	resp := sendCommand(t, engine, protocol.CmdWorkspaceSet, map[string]any{"path": workspace})
	if resp.OK {
		t.Fatal("workspace.set succeeded despite the zero-value launch spec")
	}
	if resp.Error == nil || resp.Error.Code != "pi_start_failed" {
		t.Fatalf("workspace.set error = %+v, want code pi_start_failed", resp.Error)
	}
	if got := <-zeroBinaries; got != "" {
		t.Fatalf("sidecar factory received binary %q, want the empty string (zero-value spec verbatim)", got)
	}

	// Login-helper leg: the resolver's empty binary reached the
	// construction seam verbatim, and the failure surfaced as
	// helper_failed.
	resp = sendCommand(t, engine, protocol.CmdAuthStatus, map[string]any{})
	if resp.OK {
		t.Fatal("auth.status succeeded despite the zero-value resolution")
	}
	if resp.Error == nil || resp.Error.Code != "helper_failed" {
		t.Fatalf("auth.status error = %+v, want code helper_failed", resp.Error)
	}
	if got := <-zeroBinaries; got != "" {
		t.Fatalf("login helper factory received binary %q, want the empty string (zero-value resolution verbatim)", got)
	}
}
