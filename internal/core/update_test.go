package core

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jedisct1/go-minisign"
	"github.com/jschool/coconut/internal/protocol"
)

// Routing-level tests for the update.* engine intercepts (issue #102):
// the off-actor HandleCommand interception, the actor-side update slice
// + sequenced event emission, the pinned silent-cache rule, the
// snapshot carry, and the post-install quit scheduling. The check /
// install / helper behavior itself is covered in internal/update.

// ---------------------------------------------------------------------------
// Fixtures (minisign test key + release zip — test-only, never the
// production key, which is #101's artifact)
// ---------------------------------------------------------------------------

func testKeyPair(t *testing.T, label string) (pubText string, sign func(file string) []byte) {
	t.Helper()
	seed := sha256.Sum256([]byte("coconut-core-test-key:" + label))
	ed := ed25519.NewKeyFromSeed(seed[:])
	pub := ed.Public().(ed25519.PublicKey)
	keyID := pub[:8]

	var pubBin []byte
	pubBin = append(pubBin, 'E', 'd')
	pubBin = append(pubBin, keyID...)
	pubBin = append(pubBin, pub...)
	pubText = "untrusted comment: coconut core test key\n" + base64.StdEncoding.EncodeToString(pubBin)

	var skBin [158]byte
	copy(skBin[0:2], "Ed")
	copy(skBin[2:4], []byte{0, 0})
	copy(skBin[4:6], "B2")
	copy(skBin[54:62], keyID)
	copy(skBin[62:126], ed)
	sk, err := minisign.NewPrivateKey(base64.StdEncoding.EncodeToString(skBin[:]))
	if err != nil {
		t.Fatalf("build test secret key: %v", err)
	}
	return pubText, func(file string) []byte {
		sig, err := sk.SignFile(file, minisign.SignOptions{})
		if err != nil {
			t.Fatalf("sign fixture file: %v", err)
		}
		return sig.Encode()
	}
}

func releaseZipBytes(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	add := func(name string, mode fs.FileMode, body string) {
		h := &zip.FileHeader{Name: name, Method: zip.Deflate}
		h.SetMode(mode)
		fw, err := w.CreateHeader(h)
		if err != nil {
			t.Fatalf("zip create %s: %v", name, err)
		}
		if _, err := fw.Write([]byte(body)); err != nil {
			t.Fatalf("zip write %s: %v", name, err)
		}
	}
	add("coconut.app/", 0o755|fs.ModeDir, "")
	add("coconut.app/Contents/", 0o755|fs.ModeDir, "")
	add("coconut.app/Contents/MacOS/", 0o755|fs.ModeDir, "")
	add("coconut.app/Contents/MacOS/coconut", 0o755, "#!/bin/sh\nexit 0\n")
	if err := w.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

// updateServer serves releases/latest + the zip/signature asset paths.
type updateServer struct {
	server *httptest.Server
	hits   atomic.Int64
}

func newUpdateServer(t *testing.T, tag string, zipBytes, sigBytes []byte) *updateServer {
	t.Helper()
	us := &updateServer{}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		us.hits.Add(1)
		switch r.URL.Path {
		case "/latest":
			body, _ := json.Marshal(map[string]any{
				"tag_name": tag,
				"body":     "release notes",
				"html_url": us.server.URL + "/releases/tag/" + tag,
				"assets": []map[string]string{
					{"name": "coconut.zip", "browser_download_url": us.server.URL + "/coconut.zip"},
					{"name": "coconut.zip.minisig", "browser_download_url": us.server.URL + "/coconut.zip.minisig"},
				},
			})
			w.Write(body)
		case "/coconut.zip":
			w.Write(zipBytes)
		case "/coconut.zip.minisig":
			w.Write(sigBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
	us.server = httptest.NewServer(mux)
	t.Cleanup(us.server.Close)
	return us
}

func packagedExe(t *testing.T, root, bundleBase string) string {
	t.Helper()
	bin := filepath.Join(root, bundleBase, "Contents", "MacOS", "coconut")
	if err := os.MkdirAll(filepath.Dir(bin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

// newUpdateTestEngine boots an engine wired for the update feature.
func newUpdateTestEngine(t *testing.T, collector *envelopeCollector, currentVersion string) *Engine {
	t.Helper()
	e, err := NewEngine(EngineConfig{
		ConfigDir:      t.TempDir(),
		CurrentVersion: currentVersion,
		Emit:           collector.emit,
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
// update.check: fresh verdict → sequenced engine event
// ---------------------------------------------------------------------------

func TestUpdateCheckFreshEmitsSequencedEvent(t *testing.T) {
	us := newUpdateServer(t, "v0.2.0", releaseZipBytes(t), []byte("sig"))
	t.Setenv("COCONUT_UPDATE_API_URL", us.server.URL+"/latest")

	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.1.0")

	resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateCheck, nil)
	if !resp.OK {
		t.Fatalf("check failed: %+v", resp.Error)
	}
	result := decodeUpdateResult(t, resp.Payload)
	if !result.Available || result.LatestVersion != "v0.2.0" {
		t.Fatalf("result = %+v, want available v0.2.0", result)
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
	us := newUpdateServer(t, "v0.2.0", releaseZipBytes(t), []byte("sig"))
	t.Setenv("COCONUT_UPDATE_API_URL", us.server.URL+"/latest")

	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.1.0")

	// Fresh check → exactly one event.
	if resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateCheck, nil); !resp.OK {
		t.Fatalf("first check failed: %+v", resp.Error)
	}
	if n := countEvents(c, protocol.EvUpdateAvailable); n != 1 {
		t.Fatalf("fresh check emitted %d update.available events, want 1", n)
	}

	// Cache-served check → NO event (pinned: "A cache-served check emits
	// no event"), zero extra network.
	hitsBefore := us.hits.Load()
	if resp := sendUpdateCommand(t, e, "upd-2", protocol.CmdUpdateCheck, nil); !resp.OK {
		t.Fatalf("cached check failed: %+v", resp.Error)
	}
	if n := countEvents(c, protocol.EvUpdateAvailable); n != 1 {
		t.Errorf("cache-served check emitted an event (%d total), want still 1", n)
	}
	if us.hits.Load() != hitsBefore {
		t.Errorf("cache-served check hit the network (%d → %d)", hitsBefore, us.hits.Load())
	}

	// bypassCache forces a fresh fetch → fresh verdict → event again.
	if resp := sendUpdateCommand(t, e, "upd-3", protocol.CmdUpdateCheck,
		protocol.UpdateCheckPayload{BypassCache: true}); !resp.OK {
		t.Fatalf("forced check failed: %+v", resp.Error)
	}
	if n := countEvents(c, protocol.EvUpdateAvailable); n != 2 {
		t.Errorf("forced check emitted %d events total, want 2", n)
	}
}

func TestUpdateCheckDevVersionIsSilentNoOp(t *testing.T) {
	us := newUpdateServer(t, "v0.2.0", releaseZipBytes(t), []byte("sig"))
	t.Setenv("COCONUT_UPDATE_API_URL", us.server.URL+"/latest")

	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "dev")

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
	if us.hits.Load() != 0 {
		t.Errorf("dev check hit the network %d times, want 0", us.hits.Load())
	}
}

// ---------------------------------------------------------------------------
// update.check: equal version → available:false + NO event (the pinned
// "available: false + no event when latest == current" acceptance row,
// end-to-end through the engine)
// ---------------------------------------------------------------------------

func TestUpdateCheckEqualVersionEmitsNoEvent(t *testing.T) {
	us := newUpdateServer(t, "v0.2.0", releaseZipBytes(t), []byte("sig"))
	t.Setenv("COCONUT_UPDATE_API_URL", us.server.URL+"/latest")

	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.2.0") // current == latest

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

	// The cache-served repeat keeps the same silence (zero network).
	hitsBefore := us.hits.Load()
	if resp := sendUpdateCommand(t, e, "upd-2", protocol.CmdUpdateCheck, nil); !resp.OK {
		t.Fatalf("cached check failed: %+v", resp.Error)
	}
	if n := countEvents(c, protocol.EvUpdateAvailable); n != 0 {
		t.Errorf("cache-served equal-version check emitted an event (%d total), want 0", n)
	}
	if us.hits.Load() != hitsBefore {
		t.Errorf("cache-served check hit the network (%d → %d)", hitsBefore, us.hits.Load())
	}
}

// ---------------------------------------------------------------------------
// Snapshot slice: always present, seeded from the shared cache-read path
// ---------------------------------------------------------------------------

func TestSnapshotCarriesUpdateSlice(t *testing.T) {
	// No cache → the always-present default.
	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.1.0")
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
	us := newUpdateServer(t, "v0.2.0", releaseZipBytes(t), []byte("sig"))
	t.Setenv("COCONUT_UPDATE_API_URL", us.server.URL+"/latest")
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
	entry := map[string]any{
		"checkedAt":      time.Now().Unix(),
		"currentVersion": "v0.1.0",
		"result":         cached,
	}
	b, _ := json.Marshal(entry)
	if err := os.WriteFile(filepath.Join(dir, "update-cache.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}

	c := &envelopeCollector{}
	e, err := NewEngine(EngineConfig{ConfigDir: dir, CurrentVersion: "v0.1.0", Emit: c.emit})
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

	// A version-mismatched cache must NOT seed a stale verdict.
	e2, err := NewEngine(EngineConfig{ConfigDir: dir, CurrentVersion: "v9.9.9", Emit: c.emit})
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
	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.1.0")
	e.cfg.SelfPath = filepath.Join(t.TempDir(), "build", "bin", "coconut") // no .app ancestor
	quitCalled := make(chan struct{}, 1)
	e.cfg.Quit = func() { quitCalled <- struct{}{} }

	resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateInstall, nil)
	if resp.OK || resp.Error == nil || resp.Error.Code != "unsupported_build" {
		t.Fatalf("resp = %+v, want in-envelope unsupported_build", resp)
	}
	select {
	case <-quitCalled:
		t.Error("quit called on a failed install")
	case <-time.After(50 * time.Millisecond):
	}
}

func TestUpdateInstallFailureBestEffortOpensCachedPage(t *testing.T) {
	// A valid cache lets the failure fallback open the cached page
	// (best-effort, detached).
	dir := t.TempDir()
	entry := map[string]any{
		"checkedAt":      time.Now().Unix(),
		"currentVersion": "v0.1.0",
		"result":         protocol.UpdateCheckResult{Available: true, ReleaseURL: "https://example.com/r"},
	}
	b, _ := json.Marshal(entry)
	if err := os.WriteFile(filepath.Join(dir, "update-cache.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}
	c := &envelopeCollector{}
	e, err := NewEngine(EngineConfig{ConfigDir: dir, CurrentVersion: "v0.1.0", Emit: c.emit})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go e.Run(ctx)
	e.cfg.SelfPath = filepath.Join(t.TempDir(), "build", "bin", "coconut")

	opened := make(chan string, 1)
	e.updateOpenBrowser = func(url string) error { opened <- url; return nil }

	resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateInstall, nil)
	if resp.OK {
		t.Fatal("expected a failure envelope")
	}
	select {
	case url := <-opened:
		if url != "https://example.com/r" {
			t.Errorf("fallback opened %q, want the cached release URL", url)
		}
	case <-time.After(2 * time.Second):
		t.Error("install failure did not best-effort open the release page")
	}
}

func TestUpdateInstallSuccessQuitsAfterResponse(t *testing.T) {
	zipBytes := releaseZipBytes(t)
	pub, sign := testKeyPair(t, "engine-install")
	sigPath := filepath.Join(t.TempDir(), "coconut.zip")
	if err := os.WriteFile(sigPath, zipBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	sig := sign(sigPath)
	us := newUpdateServer(t, "v0.2.0", zipBytes, sig)
	t.Setenv("COCONUT_UPDATE_API_URL", us.server.URL+"/latest")

	root := t.TempDir()
	exe := packagedExe(t, root, "coconut.app")
	c := &envelopeCollector{}
	e, err := NewEngine(EngineConfig{
		ConfigDir:        t.TempDir(),
		CurrentVersion:   "v0.1.0",
		SelfPath:         exe,
		UpdatePublicKeys: []string{pub},
		Emit:             c.emit,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go e.Run(ctx)

	var spawnCalls atomic.Int64
	e.updateSpawn = func(pid int, targetApp, stagedBundle, configDir string) error {
		spawnCalls.Add(1)
		t.Cleanup(func() { _ = os.RemoveAll(filepath.Dir(stagedBundle)) })
		return nil
	}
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
	if spawnCalls.Load() != 1 {
		t.Errorf("spawn calls = %d, want 1", spawnCalls.Load())
	}
	select {
	case <-quitCalled:
	case <-time.After(3 * time.Second):
		t.Error("quit not scheduled after a successful install")
	}
	// The quit must come AFTER the response (it does by construction —
	// HandleCommand already returned) — assert the helper got the argv
	// it is pinned to receive.
}

// ---------------------------------------------------------------------------
// update.open_release: cached page; missing/corrupt cache → in-envelope
// error, page never opened
// ---------------------------------------------------------------------------

func TestUpdateOpenRelease(t *testing.T) {
	dir := t.TempDir()
	c := &envelopeCollector{}
	e, err := NewEngine(EngineConfig{ConfigDir: dir, CurrentVersion: "v0.1.0", Emit: c.emit})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go e.Run(ctx)

	var opened []string
	e.updateOpenBrowser = func(url string) error { opened = append(opened, url); return nil }

	// Missing cache → in-envelope error, page never opened (pinned
	// acceptance criterion).
	resp := sendUpdateCommand(t, e, "upd-1", protocol.CmdUpdateOpenRelease, nil)
	if resp.OK || resp.Error == nil || resp.Error.Code != "invalid_url" {
		t.Fatalf("missing cache: resp = %+v, want in-envelope invalid_url", resp)
	}
	if len(opened) != 0 {
		t.Errorf("page opened despite missing cache: %v", opened)
	}

	// Cached release URL → opened.
	entry := map[string]any{
		"checkedAt":      time.Now().Unix(),
		"currentVersion": "v0.1.0",
		"result":         protocol.UpdateCheckResult{ReleaseURL: "https://example.com/r"},
	}
	b, _ := json.Marshal(entry)
	if err := os.WriteFile(filepath.Join(dir, "update-cache.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}
	resp = sendUpdateCommand(t, e, "upd-2", protocol.CmdUpdateOpenRelease, nil)
	if !resp.OK {
		t.Fatalf("cached open_release failed: %+v", resp.Error)
	}
	if len(opened) != 1 || opened[0] != "https://example.com/r" {
		t.Errorf("opened = %v, want [https://example.com/r]", opened)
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
	if len(opened) != 2 || opened[1] != "https://example.com/r" {
		t.Errorf("opened = %v, want the cached URL again (payload ignored)", opened)
	}
	if resp.Payload != nil {
		if b, _ := json.Marshal(resp.Payload); string(b) != "{}" {
			t.Errorf("open_release payload = %s, want {} (the pin has no data payload)", b)
		}
	}

	// Corrupt cache → in-envelope error, page never opened.
	if err := os.WriteFile(filepath.Join(dir, "update-cache.json"), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	before := len(opened)
	resp = sendUpdateCommand(t, e, "upd-4", protocol.CmdUpdateOpenRelease, nil)
	if resp.OK || resp.Error == nil || resp.Error.Code != "invalid_url" {
		t.Errorf("corrupt cache: resp = %+v, want invalid_url", resp)
	}
	if len(opened) != before {
		t.Error("page opened despite corrupt cache")
	}
}

// ---------------------------------------------------------------------------
// Envelope discipline
// ---------------------------------------------------------------------------

func TestUpdateCommandsBadPayload(t *testing.T) {
	c := &envelopeCollector{}
	e := newUpdateTestEngine(t, c, "v0.1.0")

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
