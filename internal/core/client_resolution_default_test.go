package core

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/jschool/coconut/internal/piadapter"
	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Default production wiring (issue #224 fallback coverage).
//
// These tests pin the FALLBACK half of the #224 contract: with no
// LaunchSpecBuilder / LoginHelperResolver injected, the engine uses the
// default production wiring (buildLaunchSpec / defaultLoginHelperResolver
// in this package), which honors the fakepi dev seam
// (COCONUT_PI_BINARY / COCONUT_PI_SCENARIO / COCONUT_LOGIN_HELPER).
//
// They deliberately need the env overrides and fakepi paths, so they live
// in their own file, keeping the injected-fake tests
// (client_resolution_seam_test.go) free of env overrides and fakepi
// fixtures per #224's acceptance criteria.
// ---------------------------------------------------------------------------

// envHas reports whether the KEY=VALUE pair appears in the env slice.
func envHas(env []string, kv string) bool {
	for _, e := range env {
		if e == kv {
			return true
		}
	}
	return false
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
