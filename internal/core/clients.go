package core

import (
	"context"
	"os"
	"path/filepath"
	"time"

	"github.com/jschool/coconut/internal/piadapter"
	"github.com/jschool/coconut/internal/pilogin"
	"github.com/jschool/coconut/internal/wire"
)

// ---------------------------------------------------------------------------
// Client seams (issue #192, contract types from issue #252)
//
// The engine's lifecycle code (startSidecarLocked / stopSidecarLocked /
// onSidecarGone and the login-helper equivalents) talks to these
// interfaces instead of the concrete adapter clients, so an alternative
// implementation can be injected via EngineConfig's factory hooks without
// launching a real subprocess.
//
// Every type name in a seam signature comes from internal/wire, the
// types-only contract package the adapters and the engine both name
// (wire.SidecarResponse / wire.LoginResponse / wire.Event /
// wire.LaunchSpec). Neither package owns the vocabulary: internal/core
// imports internal/piadapter / internal/pilogin for construction calls
// only (defaultSidecarClient and friends below), never for a type name.
//
// The compile-time assertions below pin that both low-level clients still
// satisfy their seam, so a future signature drift fails the build rather
// than a review.
// ---------------------------------------------------------------------------

var (
	_ SidecarClient     = (*piadapter.Client)(nil)
	_ LoginHelperClient = (*pilogin.Client)(nil)
)

// SidecarClient is exactly what the engine consumes from the low-level
// pi sidecar client. *piadapter.Client satisfies it as-is.
type SidecarClient interface {
	Command(ctx context.Context, name string, fields map[string]any) (wire.SidecarResponse, error)
	Send(obj map[string]any) error
	Events() <-chan wire.Event
	Exited() <-chan struct{}
	ExitErr() error
	Close() error
	// WaitForExit is part of the graceful-stop contract pinned by
	// TestStopSidecarAllowsFinalFlush: stopSidecarLocked gives the sidecar
	// a bounded grace period to flush and exit on its own before falling
	// back to killing the process handle.
	WaitForExit(timeout time.Duration) bool
}

// LoginHelperClient is exactly what the engine consumes from the
// low-level login-helper client. *pilogin.Client satisfies it as-is, and
// the assertion above pins it.
// No WaitForExit/process handle: the engine never kills the helper on
// purpose (loginProc is assigned and never read).
type LoginHelperClient interface {
	CommandID(ctx context.Context, id, name string, fields map[string]any) (wire.LoginResponse, error)
	Send(obj map[string]any) error
	Events() <-chan wire.Event
	Exited() <-chan struct{}
	ExitErr() error
	Close() error
}

// SidecarFactory constructs the sidecar client for startSidecarLocked.
// The *os.Process is the kill handle for the graceful-stop fallback
// (nil is allowed: Close + WaitForExit then stand alone). Implementations
// must return a comparable dynamic type (e.g. a pointer), since the
// onSidecarGone identity guard compares clients with !=.
type SidecarFactory func(spec wire.LaunchSpec) (SidecarClient, *os.Process, error)

// LoginHelperFactory constructs the login-helper client for
// startLoginHelperLocked. The *os.Process is currently unused by the
// engine (kept for symmetry with SidecarFactory; the helper is only ever
// closed, never killed).
type LoginHelperFactory func(binary string, env []string) (LoginHelperClient, *os.Process, error)

// defaultSidecarClient is the nil-factory wiring for EngineConfig's
// SidecarFactory: the production path, unchanged. The launch spec (which
// honors COCONUT_PI_BINARY / COCONUT_PI_SCENARIO via buildLaunchSpec's
// fakepi seam) is assembled by the caller; this only spawns the process
// and adapts the returned *exec.Cmd to the seam's shapes.
func defaultSidecarClient(spec wire.LaunchSpec) (SidecarClient, *os.Process, error) {
	client, cmd, err := piadapter.StartProcess(piadapter.ProcessConfig{
		Binary: spec.Binary,
		Args:   spec.Args,
		Dir:    spec.Dir,
	}, piadapter.MergedEnv(spec.Env))
	if err != nil {
		return nil, nil, err
	}
	return client, cmd.Process, nil
}

// defaultLoginHelperClient is the nil-factory wiring for
// EngineConfig's LoginHelperFactory: the production path, unchanged
// (the resolved binary honors COCONUT_LOGIN_HELPER via
// pilogin.ResolveLoginHelper, done by the caller).
func defaultLoginHelperClient(binary string, env []string) (LoginHelperClient, *os.Process, error) {
	client, cmd, err := pilogin.StartProcess(binary, env)
	if err != nil {
		return nil, nil, err
	}
	return client, cmd.Process, nil
}

// defaultLoginHelperResolver is the nil-resolver wiring for
// EngineConfig's LoginHelperResolver (issue #224): today's production
// path, moved verbatim out of startLoginHelperLocked (auth.go). It honors
// COCONUT_LOGIN_HELPER via pilogin.ResolveLoginHelper and injects the
// shared agent dir into the helper's env via pilogin.MergedEnv.
func defaultLoginHelperResolver(cfg EngineConfig) (string, []string) {
	binary := pilogin.ResolveLoginHelper(cfg.SelfPath)
	agentDir := filepath.Join(cfg.ConfigDir, "agent")
	env := pilogin.MergedEnv([]string{"COCONUT_AGENT_DIR=" + agentDir})
	return binary, env
}
