package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/jschool/coconut/internal/protocol"
	"github.com/jschool/coconut/internal/update"
)

// Routing-level tests for the update.* engine intercepts (issue #102,
// re-seamed by #193): the off-actor HandleCommand interception, the
// actor-side update slice + sequenced event emission, the pinned
// silent-cache rule, the snapshot carry, and the post-install quit
// scheduling. Since #193 every test injects an in-memory stub Updater
// directly — no httptest server, no COCONUT_UPDATE_API_URL env var, no
// live network. The check / install / cache / open-release behavior
// itself (including internal/update's seams: APIURL / HTTPClient / Now /
// SpawnHelper / browser hook) is covered in internal/update and
// internal/coreupdate.

// ---------------------------------------------------------------------------
// Stub updaters (the #193 seam: constructor-injected, in-memory)
// ---------------------------------------------------------------------------

// noopUpdater is the Updater injected by tests that never exercise the
// update flows: Cached always misses (identical to an empty config dir
// under the real cache-read path) and the flow methods fail closed.
type noopUpdater struct{}

func (noopUpdater) Cached(string, string) (protocol.UpdateCheckResult, bool) {
	return protocol.UpdateCheckResult{}, false
}

func (noopUpdater) Check(_ context.Context, in UpdateCheckInput) (UpdateCheckOutcome, error) {
	return UpdateCheckOutcome{Result: protocol.UpdateCheckResult{CurrentVersion: in.CurrentVersion}}, nil
}

func (noopUpdater) Install(_ context.Context, _ UpdateInstallInput) (protocol.UpdateInstallResult, error) {
	return protocol.UpdateInstallResult{}, errors.New("noop updater: install not wired")
}

func (noopUpdater) OpenRelease(string, string) (string, error) {
	return "", errors.New("noop updater: open_release not wired")
}

var _ Updater = noopUpdater{}

// stubUpdater is a programmable in-memory core.Updater. Each method
// records its inputs (under mu) and then delegates to the optional hook
// func (invoked WITHOUT mu held, so hooks may read the recorded calls
// through the stub's accessor methods). With no hook set, the zero-value
// behavior applies: Cached misses, Check/Install return zero results,
// OpenRelease fails.
type stubUpdater struct {
	mu sync.Mutex

	cachedResult protocol.UpdateCheckResult
	cachedOK     bool
	cachedFunc   func(configDir, currentVersion string) (protocol.UpdateCheckResult, bool)
	cachedCalls  [][2]string // {configDir, currentVersion}

	checkFunc  func(in UpdateCheckInput) (UpdateCheckOutcome, error)
	checkCalls []UpdateCheckInput

	installFunc  func(in UpdateInstallInput) (protocol.UpdateInstallResult, error)
	installCalls []UpdateInstallInput

	openFunc  func(configDir, url string) (string, error)
	openCalls [][2]string // {configDir, url}
}

var _ Updater = (*stubUpdater)(nil)

func (s *stubUpdater) Cached(configDir, currentVersion string) (protocol.UpdateCheckResult, bool) {
	s.mu.Lock()
	s.cachedCalls = append(s.cachedCalls, [2]string{configDir, currentVersion})
	s.mu.Unlock()
	if s.cachedFunc != nil {
		return s.cachedFunc(configDir, currentVersion)
	}
	return s.cachedResult, s.cachedOK
}

func (s *stubUpdater) Check(_ context.Context, in UpdateCheckInput) (UpdateCheckOutcome, error) {
	s.mu.Lock()
	s.checkCalls = append(s.checkCalls, in)
	s.mu.Unlock()
	if s.checkFunc != nil {
		return s.checkFunc(in)
	}
	return UpdateCheckOutcome{}, nil
}

func (s *stubUpdater) Install(_ context.Context, in UpdateInstallInput) (protocol.UpdateInstallResult, error) {
	s.mu.Lock()
	s.installCalls = append(s.installCalls, in)
	s.mu.Unlock()
	if s.installFunc != nil {
		return s.installFunc(in)
	}
	return protocol.UpdateInstallResult{}, nil
}

func (s *stubUpdater) OpenRelease(configDir, url string) (string, error) {
	s.mu.Lock()
	s.openCalls = append(s.openCalls, [2]string{configDir, url})
	s.mu.Unlock()
	if s.openFunc != nil {
		return s.openFunc(configDir, url)
	}
	return "", errors.New("stub updater: open_release not wired")
}

// openCallCount reports how many OpenRelease calls have been recorded
// (hooks run outside the stub's lock; this is the race-free accessor).
func (s *stubUpdater) openCallCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.openCalls)
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// newUpdateTestEngine boots an engine wired with the given injected
// Updater (the #193 seam — there is no env-var or package-internal
// fallback).
func newUpdateTestEngine(t *testing.T, collector *envelopeCollector, currentVersion string, updater Updater) *Engine {
	t.Helper()
	e, err := NewEngine(EngineConfig{
		ConfigDir:      t.TempDir(),
		CurrentVersion: currentVersion,
		Emit:           collector.emit,
		Updater:        updater,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go e.Run(ctx)
	return e
}

func sendUpdateCommand(t *testing.T, e *Engine, id, name string, payload any) protocol.CommandResponse {
	t.Helper()
	req := map[string]any{"type": "command", "id": id, "name": name}
	if payload != nil {
		req["payload"] = payload
	}
	raw, _ := json.Marshal(req)
	var resp protocol.CommandResponse
	if err := json.Unmarshal(e.HandleCommand(context.Background(), raw), &resp); err != nil {
		t.Fatalf("response not JSON: %v", err)
	}
	return resp
}

func decodeUpdateResult(t *testing.T, payload any) protocol.UpdateCheckResult {
	t.Helper()
	b, _ := json.Marshal(payload)
	var r protocol.UpdateCheckResult
	if err := json.Unmarshal(b, &r); err != nil {
		t.Fatalf("payload not an UpdateCheckResult: %v", err)
	}
	return r
}

// ---------------------------------------------------------------------------
// NewEngine: the injected Updater is required (fails closed on nil)
// ---------------------------------------------------------------------------

func TestNewEngineRequiresUpdater(t *testing.T) {
	if _, err := NewEngine(EngineConfig{ConfigDir: t.TempDir()}); err == nil {
		t.Fatal("NewEngine accepted a nil Updater — the #193 injection seam is optional again")
	}
}

// ---------------------------------------------------------------------------
// update.check: fresh verdict → sequenced engine event
// ---------------------------------------------------------------------------

func TestUpdateCheckFreshEmitsSequencedEvent(t *testing.T) {
	stub := &stubUpdater{checkFunc: func(in UpdateCheckInput) (UpdateCheckOutcome, error) {
		return UpdateCheckOutcome{Result: protocol.UpdateCheckResult{
			Available:      true,
			CurrentVersion: in.CurrentVersion,
			LatestVersion:  "v0.2.0",
			ReleaseURL:     "https://example.com/releases/tag/v0.2.0",
			Notes:          "release notes",
		}}, nil
	}}

	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.1.0", stub)

	resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateCheck, nil)
	if !resp.OK {
		t.Fatalf("check failed: %+v", resp.Error)
	}
	result := decodeUpdateResult(t, resp.Payload)
	if !result.Available || result.LatestVersion != "v0.2.0" {
		t.Fatalf("result = %+v, want available v0.2.0", result)
	}

	// The engine forwards its wired inputs to the injected updater.
	if len(stub.checkCalls) != 1 {
		t.Fatalf("updater Check calls = %d, want 1", len(stub.checkCalls))
	}
	if got := stub.checkCalls[0]; got.CurrentVersion != "v0.1.0" || got.Force || got.ConfigDir != e.cfg.ConfigDir {
		t.Errorf("Check input = %+v, want {ConfigDir:%s, CurrentVersion:v0.1.0, Force:false}", got, e.cfg.ConfigDir)
	}

	// The pinned event: engine-emitted with the window's REAL seq
	// (emitEvent assigns it — never 0), correlated to the command, and
	// payload byte-identical to the response.
	_, payload, ok := c.find(t, isEvent(protocol.EvUpdateAvailable))
	if !ok {
		t.Fatal("update.available event not emitted for a fresh strictly-newer check")
	}
	var env struct {
		Seq           uint64          `json:"seq"`
		CorrelationID string          `json:"correlationId"`
		Payload       json.RawMessage `json:"payload"`
	}
	// Re-find with the full envelope (find returns only the payload).
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, raw := range c.envs {
		var head struct {
			Type string          `json:"type"`
			Name string          `json:"name"`
			Seq  uint64          `json:"seq"`
			CID  string          `json:"correlationId"`
			P    json.RawMessage `json:"payload"`
		}
		if err := json.Unmarshal(raw, &head); err == nil && head.Type == "event" && head.Name == protocol.EvUpdateAvailable {
			env = struct {
				Seq           uint64          `json:"seq"`
				CorrelationID string          `json:"correlationId"`
				Payload       json.RawMessage `json:"payload"`
			}{head.Seq, head.CID, head.P}
			break
		}
	}
	if env.Seq == 0 {
		t.Error("update.available emitted with seq 0 — the frontend pipeline drops seq<=lastBackendSeq")
	}
	if env.CorrelationID != "upd-1" {
		t.Errorf("correlationId = %q, want the command id", env.CorrelationID)
	}
	var evResult protocol.UpdateCheckResult
	if err := json.Unmarshal(env.Payload, &evResult); err != nil || evResult != result {
		t.Errorf("event payload = %+v (%v), want the response payload %+v", evResult, err, result)
	}
	_ = payload
}

// ---------------------------------------------------------------------------
// update.check: the pinned silent-cache rule
// ---------------------------------------------------------------------------

func TestUpdateCheckCacheServedEmitsNoEvent(t *testing.T) {
	// First (non-forced) check → fresh verdict; later non-forced checks
	// → cache-served (ServedFromCache); forced checks → fresh again.
	var calls int
	stub := &stubUpdater{checkFunc: func(in UpdateCheckInput) (UpdateCheckOutcome, error) {
		result := protocol.UpdateCheckResult{
			Available:      true,
			CurrentVersion: in.CurrentVersion,
			LatestVersion:  "v0.2.0",
		}
		if !in.Force {
			calls++
			if calls > 1 {
				return UpdateCheckOutcome{Result: result, ServedFromCache: true}, nil
			}
		}
		return UpdateCheckOutcome{Result: result}, nil
	}}

	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.1.0", stub)

	// Fresh check → exactly one event.
	if resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateCheck, nil); !resp.OK {
		t.Fatalf("first check failed: %+v", resp.Error)
	}
	if n := countEvents(c, protocol.EvUpdateAvailable); n != 1 {
		t.Fatalf("fresh check emitted %d update.available events, want 1", n)
	}

	// Cache-served check → NO event (pinned: "A cache-served check emits
	// no event").
	if resp := sendUpdateCommand(t, e, "upd-2", protocol.CmdUpdateCheck, nil); !resp.OK {
		t.Fatalf("cached check failed: %+v", resp.Error)
	}
	if n := countEvents(c, protocol.EvUpdateAvailable); n != 1 {
		t.Errorf("cache-served check emitted an event (%d total), want still 1", n)
	}

	// bypassCache forces a fresh fetch → fresh verdict → event again.
	if resp := sendUpdateCommand(t, e, "upd-3", protocol.CmdUpdateCheck,
		protocol.UpdateCheckPayload{BypassCache: true}); !resp.OK {
		t.Fatalf("forced check failed: %+v", resp.Error)
	}
	if n := countEvents(c, protocol.EvUpdateAvailable); n != 2 {
		t.Errorf("forced check emitted %d events total, want 2", n)
	}
	if len(stub.checkCalls) != 3 {
		t.Fatalf("updater Check calls = %d, want 3", len(stub.checkCalls))
	}
	if !stub.checkCalls[2].Force {
		t.Error("bypassCache payload did not reach the updater as Force")
	}
}

func TestUpdateCheckDevVersionIsSilentNoOp(t *testing.T) {
	// A dev stamp never claims an update: the verdict is available:false
	// + "not a release" and the engine emits nothing (the zero-network
	// side of the no-op is internal/update's pinned behavior).
	stub := &stubUpdater{checkFunc: func(in UpdateCheckInput) (UpdateCheckOutcome, error) {
		return UpdateCheckOutcome{Result: protocol.UpdateCheckResult{
			Available:      false,
			CurrentVersion: in.CurrentVersion,
			Error:          "not a release",
		}}, nil
	}}

	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "dev", stub)

	resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateCheck, nil)
	if !resp.OK {
		t.Fatalf("dev check failed: %+v", resp.Error)
	}
	result := decodeUpdateResult(t, resp.Payload)
	if result.Available || result.Error != "not a release" {
		t.Errorf("result = %+v, want available:false error:not a release", result)
	}
	if n := countEvents(c, protocol.EvUpdateAvailable); n != 0 {
		t.Errorf("dev check emitted %d events, want 0", n)
	}
}

// ---------------------------------------------------------------------------
// update.check: equal version → available:false + NO event (the pinned
// "available: false + no event when latest == current" acceptance row,
// end-to-end through the engine)
// ---------------------------------------------------------------------------

func TestUpdateCheckEqualVersionEmitsNoEvent(t *testing.T) {
	var calls int
	stub := &stubUpdater{checkFunc: func(in UpdateCheckInput) (UpdateCheckOutcome, error) {
		result := protocol.UpdateCheckResult{
			Available:      false,
			CurrentVersion: in.CurrentVersion,
			LatestVersion:  "v0.2.0",
		}
		calls++
		return UpdateCheckOutcome{Result: result, ServedFromCache: calls > 1}, nil
	}}

	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.2.0", stub) // current == latest

	resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateCheck, nil)
	if !resp.OK {
		t.Fatalf("check failed: %+v", resp.Error)
	}
	result := decodeUpdateResult(t, resp.Payload)
	if result.Available || result.Error != "" || result.LatestVersion != "v0.2.0" {
		t.Fatalf("result = %+v, want a successful available:false v0.2.0 verdict", result)
	}
	if n := countEvents(c, protocol.EvUpdateAvailable); n != 0 {
		t.Errorf("equal-version check emitted %d update.available events, want 0", n)
	}

	// The cache-served repeat keeps the same silence.
	if resp := sendUpdateCommand(t, e, "upd-2", protocol.CmdUpdateCheck, nil); !resp.OK {
		t.Fatalf("cached check failed: %+v", resp.Error)
	}
	if n := countEvents(c, protocol.EvUpdateAvailable); n != 0 {
		t.Errorf("cache-served equal-version check emitted an event (%d total), want 0", n)
	}
}

// ---------------------------------------------------------------------------
// Snapshot slice: always present, seeded from the shared cache-read path
// ---------------------------------------------------------------------------

func TestSnapshotCarriesUpdateSlice(t *testing.T) {
	// No cache → the always-present default.
	stub := &stubUpdater{}
	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.1.0", stub)
	var snap protocol.Snapshot
	if err := json.Unmarshal(e.RequestSnapshot(), &snap); err != nil {
		t.Fatal(err)
	}
	if snap.State.Update.Available || snap.State.Update.CurrentVersion != "v0.1.0" {
		t.Errorf("boot snapshot update slice = %+v, want {available:false, currentVersion:v0.1.0}", snap.State.Update)
	}
	// The wire always carries the key (no omitempty) — #103 renders the
	// chip state from it with no event.
	raw := e.RequestSnapshot()
	var top map[string]json.RawMessage
	_ = json.Unmarshal(raw, &top)
	var state map[string]json.RawMessage
	_ = json.Unmarshal(top["state"], &state)
	if _, ok := state["update"]; !ok {
		t.Error("snapshot state has no update key (must be always present)")
	}

	// After a fresh check the slice carries the verdict.
	stub.checkFunc = func(in UpdateCheckInput) (UpdateCheckOutcome, error) {
		return UpdateCheckOutcome{Result: protocol.UpdateCheckResult{
			Available:      true,
			CurrentVersion: in.CurrentVersion,
			LatestVersion:  "v0.2.0",
		}}, nil
	}
	if resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateCheck, nil); !resp.OK {
		t.Fatalf("check failed: %+v", resp.Error)
	}
	if err := json.Unmarshal(e.RequestSnapshot(), &snap); err != nil {
		t.Fatal(err)
	}
	if !snap.State.Update.Available || snap.State.Update.LatestVersion != "v0.2.0" {
		t.Errorf("post-check snapshot update slice = %+v, want the v0.2.0 verdict", snap.State.Update)
	}
}

func TestNewEngineSeedsUpdateSliceFromCache(t *testing.T) {
	dir := t.TempDir()
	cached := protocol.UpdateCheckResult{
		Available: true, CurrentVersion: "v0.1.0",
		LatestVersion: "v0.2.0", ReleaseURL: "https://example/r",
	}
	// The boot seed routes through the injected updater's cache-read:
	// a fresh, version-matched verdict seeds; a version mismatch does
	// not (the implementation owns the freshness rules).
	stub := &stubUpdater{cachedFunc: func(_, currentVersion string) (protocol.UpdateCheckResult, bool) {
		if currentVersion == "v0.1.0" {
			return cached, true
		}
		return protocol.UpdateCheckResult{}, false
	}}

	c := &envelopeCollector{}
	e, err := NewEngine(EngineConfig{ConfigDir: dir, CurrentVersion: "v0.1.0", Emit: c.emit, Updater: stub})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go e.Run(ctx)

	var snap protocol.Snapshot
	if err := json.Unmarshal(e.RequestSnapshot(), &snap); err != nil {
		t.Fatal(err)
	}
	if snap.State.Update != cached {
		t.Errorf("boot snapshot update slice = %+v, want the cached verdict %+v", snap.State.Update, cached)
	}
	if len(stub.cachedCalls) != 1 || stub.cachedCalls[0] != [2]string{dir, "v0.1.0"} {
		t.Errorf("boot cache-read calls = %v, want one ({%s, v0.1.0})", stub.cachedCalls, dir)
	}

	// A version-mismatched cache must NOT seed a stale verdict.
	e2, err := NewEngine(EngineConfig{ConfigDir: dir, CurrentVersion: "v9.9.9", Emit: c.emit, Updater: stub})
	if err != nil {
		t.Fatal(err)
	}
	go e2.Run(ctx)
	var snap2 protocol.Snapshot
	if err := json.Unmarshal(e2.RequestSnapshot(), &snap2); err != nil {
		t.Fatal(err)
	}
	if snap2.State.Update.Available {
		t.Errorf("version-mismatched cache seeded a stale verdict: %+v", snap2.State.Update)
	}
}

// ---------------------------------------------------------------------------
// update.install: failure envelope, best-effort fallback, quit scheduling
// ---------------------------------------------------------------------------

func TestUpdateInstallUnsupportedBuildQuitsNothing(t *testing.T) {
	stub := &stubUpdater{installFunc: func(in UpdateInstallInput) (protocol.UpdateInstallResult, error) {
		return protocol.UpdateInstallResult{}, &update.Error{
			Code:    update.CodeUnsupportedBuild,
			Message: "running outside a packaged .app bundle",
		}
	}}
	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.1.0", stub)
	e.cfg.SelfPath = filepath.Join(t.TempDir(), "build", "bin", "coconut") // no .app ancestor
	quitCalled := make(chan struct{}, 1)
	e.cfg.Quit = func() { quitCalled <- struct{}{} }

	resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateInstall, nil)
	if resp.OK || resp.Error == nil || resp.Error.Code != "unsupported_build" {
		t.Fatalf("resp = %+v, want in-envelope unsupported_build (update.ErrorCode mapping through the seam)", resp)
	}
	select {
	case <-quitCalled:
		t.Error("quit called on a failed install")
	case <-time.After(50 * time.Millisecond):
	}

	// The engine forwards its wiring into the install input.
	if len(stub.installCalls) != 1 {
		t.Fatalf("updater Install calls = %d, want 1", len(stub.installCalls))
	}
	if got := stub.installCalls[0]; got.Executable != e.cfg.SelfPath || got.CurrentVersion != "v0.1.0" || got.ConfigDir != e.cfg.ConfigDir {
		t.Errorf("Install input = %+v, want Executable/CurrentVersion/ConfigDir from EngineConfig", got)
	}
}

func TestUpdateInstallFailureBestEffortOpenRelease(t *testing.T) {
	// Pinned fallback: a failed user-initiated install best-effort
	// opens the release page (detached, never blocking the error path);
	// the engine hands the updater the config dir and an empty url (the
	// updater resolves the cached release URL — internal/update's
	// pinned behavior).
	opened := make(chan [2]string, 1)
	stub := &stubUpdater{
		installFunc: func(UpdateInstallInput) (protocol.UpdateInstallResult, error) {
			return protocol.UpdateInstallResult{}, &update.Error{Code: update.CodeUnsupportedBuild, Message: "dev run"}
		},
		openFunc: func(configDir, url string) (string, error) {
			opened <- [2]string{configDir, url}
			return "https://example.com/r", nil
		},
	}
	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.1.0", stub)
	e.cfg.SelfPath = filepath.Join(t.TempDir(), "build", "bin", "coconut")

	resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateInstall, nil)
	if resp.OK || resp.Error == nil || resp.Error.Code != "unsupported_build" {
		t.Fatalf("resp = %+v, want an in-envelope failure", resp)
	}
	select {
	case got := <-opened:
		if got != [2]string{e.cfg.ConfigDir, ""} {
			t.Errorf("fallback OpenRelease = %v, want {%s, \"\"} (cached-page resolution is the updater's job)", got, e.cfg.ConfigDir)
		}
	case <-time.After(2 * time.Second):
		t.Error("install failure did not best-effort open the release page")
	}
}

func TestUpdateInstallSuccessQuitsAfterResponse(t *testing.T) {
	stub := &stubUpdater{installFunc: func(UpdateInstallInput) (protocol.UpdateInstallResult, error) {
		return protocol.UpdateInstallResult{Started: true, Tag: "v0.2.0"}, nil
	}}
	selfPath := filepath.Join(t.TempDir(), "coconut.app", "Contents", "MacOS", "coconut")
	c := &envelopeCollector{}
	e, err := NewEngine(EngineConfig{
		ConfigDir:        t.TempDir(),
		CurrentVersion:   "v0.1.0",
		SelfPath:         selfPath,
		UpdatePublicKeys: []string{"fixture-pub-key"},
		Emit:             c.emit,
		Updater:          stub,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go e.Run(ctx)

	quitCalled := make(chan struct{}, 1)
	e.cfg.Quit = func() { quitCalled <- struct{}{} }

	resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateInstall, nil)
	if !resp.OK {
		b, _ := json.Marshal(resp.Error)
		t.Fatalf("install failed: %s", b)
	}
	var result protocol.UpdateInstallResult
	if b, _ := json.Marshal(resp.Payload); json.Unmarshal(b, &result) != nil || !result.Started || result.Tag != "v0.2.0" {
		t.Fatalf("payload = %+v, want {started:true, tag:v0.2.0}", resp.Payload)
	}
	select {
	case <-quitCalled:
	case <-time.After(3 * time.Second):
		t.Error("quit not scheduled after a successful install")
	}
	// The quit must come AFTER the response (it does by construction —
	// HandleCommand already returned).
	// The engine's wiring reaches the updater verbatim.
	if len(stub.installCalls) != 1 {
		t.Fatalf("updater Install calls = %d, want 1", len(stub.installCalls))
	}
	if got := stub.installCalls[0]; got.Executable != selfPath || got.CurrentVersion != "v0.1.0" ||
		len(got.PublicKeys) != 1 || got.PublicKeys[0] != "fixture-pub-key" {
		t.Errorf("Install input = %+v, want the EngineConfig wiring (SelfPath/CurrentVersion/UpdatePublicKeys)", got)
	}
}

// ---------------------------------------------------------------------------
// update.open_release: cached page; missing/corrupt cache → in-envelope
// error, page never opened
// ---------------------------------------------------------------------------

func TestUpdateOpenRelease(t *testing.T) {
	dir := t.TempDir()
	stub := &stubUpdater{}
	stub.openFunc = func(configDir, url string) (string, error) {
		// The engine always passes an empty url (the updater resolves
		// the cached release URL itself) and the engine's config dir.
		if url != "" || configDir != dir {
			return "", fmt.Errorf("unexpected OpenRelease(%q, %q)", configDir, url)
		}
		switch stub.openCallCount() {
		case 2, 3: // cached release URL → opened
			return "https://example.com/r", nil
		default: // missing (call 1) / corrupt (call 4) cache → pinned
			return "", &update.Error{Code: update.CodeInvalidURL, Message: "no cached release URL (cache missing or corrupt)"}
		}
	}
	c := &envelopeCollector{}
	e, err := NewEngine(EngineConfig{ConfigDir: dir, CurrentVersion: "v0.1.0", Emit: c.emit, Updater: stub})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go e.Run(ctx)

	// Missing cache → in-envelope error (pinned acceptance criterion:
	// the page is never opened — the updater owns that guarantee; the
	// engine surfaces the error and claims nothing).
	resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateOpenRelease, nil)
	if resp.OK || resp.Error == nil || resp.Error.Code != "invalid_url" {
		t.Fatalf("missing cache: resp = %+v, want in-envelope invalid_url", resp)
	}

	// Cached release URL → opened.
	resp = sendUpdateCommand(t, e, "upd-2", protocol.CmdUpdateOpenRelease, nil)
	if !resp.OK {
		t.Fatalf("cached open_release failed: %+v", resp.Error)
	}

	// Pinned empty-payload contract: update.open_release carries NO
	// payload ("Cmd.UpdateOpenRelease — {}"). Any payload is ignored,
	// not parsed: a non-object payload must not produce bad_payload and
	// must not change behavior — the cached URL still opens, and the
	// ok response carries no url data.
	resp = sendUpdateCommand(t, e, "upd-3", protocol.CmdUpdateOpenRelease,
		json.RawMessage(`"some-ignored-payload"`))
	if !resp.OK {
		t.Fatalf("open_release with stray payload failed: %+v", resp.Error)
	}
	if resp.Payload != nil {
		if b, _ := json.Marshal(resp.Payload); string(b) != "{}" {
			t.Errorf("open_release payload = %s, want {} (the pin has no data payload)", b)
		}
	}

	// Corrupt cache → in-envelope error.
	resp = sendUpdateCommand(t, e, "upd-4", protocol.CmdUpdateOpenRelease, nil)
	if resp.OK || resp.Error == nil || resp.Error.Code != "invalid_url" {
		t.Errorf("corrupt cache: resp = %+v, want invalid_url", resp)
	}

	// Every call carried the pinned no-payload, cache-resolved contract.
	if len(stub.openCalls) != 4 {
		t.Fatalf("OpenRelease calls = %d, want 4", len(stub.openCalls))
	}
	for _, call := range stub.openCalls {
		if call != [2]string{dir, ""} {
			t.Errorf("OpenRelease call = %v, want {%s, \"\"} for every call", call, dir)
		}
	}
}

// ---------------------------------------------------------------------------
// Envelope discipline
// ---------------------------------------------------------------------------

func TestUpdateCommandsBadPayload(t *testing.T) {
	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.1.0", &stubUpdater{})

	// Only update.check parses a payload. update.open_release is pinned
	// with no payload ("Cmd.UpdateOpenRelease — {}") and ignores any
	// payload — covered by TestUpdateOpenRelease.
	for _, tc := range []struct{ name, raw string }{
		{protocol.CmdUpdateCheck, `{"type":"command","id":"x","name":"update.check","payload":"not-an-object"}`},
	} {
		var resp protocol.CommandResponse
		if err := json.Unmarshal(e.HandleCommand(context.Background(), []byte(tc.raw)), &resp); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if resp.OK || resp.Error == nil || resp.Error.Code != "bad_payload" {
			t.Errorf("%s: resp = %+v, want bad_payload", tc.name, resp)
		}
	}
}
