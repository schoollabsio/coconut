package coreupdate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/jschool/coconut/internal/core"
	"github.com/jschool/coconut/internal/protocol"
	"github.com/jschool/coconut/internal/update"
)

// Adapter tests for the production core.Updater (#193): the injectable
// seams (APIURL / HTTPClient / Now / SpawnHelper / OpenBrowser) reach
// internal/update through constructor wiring — no env var, no live
// network beyond the local httptest server.

func serveLatest(t *testing.T, tag string) *httptest.Server {
	t.Helper()
	var srvURL string // set once the server exists; handlers run after
	mux := http.NewServeMux()
	mux.HandleFunc("/latest", func(w http.ResponseWriter, r *http.Request) {
		body, _ := json.Marshal(map[string]any{
			"tag_name": tag,
			"body":     "release notes",
			"html_url": "https://example.com/releases/tag/" + tag,
			"assets": []map[string]string{
				{"name": "coconut.zip", "browser_download_url": srvURL + "/coconut.zip"},
				{"name": "coconut.zip.minisig", "browser_download_url": srvURL + "/coconut.zip.minisig"},
			},
		})
		w.Write(body)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	srvURL = srv.URL
	return srv
}

// TestCheckWiresAPIURLSeam pins that the adapter forwards APIURL and
// maps internal/update's outcome (fresh, not cache-served) into
// core.UpdateCheckOutcome.
func TestCheckWiresAPIURLSeam(t *testing.T) {
	srv := serveLatest(t, "v0.2.0")
	dir := t.TempDir()
	u := &Updater{APIURL: srv.URL + "/latest", HTTPClient: srv.Client()}

	out, err := u.Check(context.Background(), core.UpdateCheckInput{
		ConfigDir:      dir,
		CurrentVersion: "v0.1.0",
	})
	if err != nil {
		t.Fatalf("Check: %v", err)
	}
	if out.ServedFromCache || !out.Result.Available || out.Result.LatestVersion != "v0.2.0" {
		t.Fatalf("outcome = %+v, want a fresh available v0.2.0 verdict", out)
	}
}

// TestCheckNowSeamPinsCacheServedRule pins that the Now seam reaches
// internal/update's cache-freshness clock: after a successful check
// wrote the cache, a repeat check served from cache (zero network).
func TestCheckNowSeamPinsCacheServedRule(t *testing.T) {
	srv := serveLatest(t, "v0.2.0")
	dir := t.TempDir()
	u := &Updater{APIURL: srv.URL + "/latest", HTTPClient: srv.Client()}
	ctx := context.Background()
	in := core.UpdateCheckInput{ConfigDir: dir, CurrentVersion: "v0.1.0"}

	if _, err := u.Check(ctx, in); err != nil {
		t.Fatalf("first Check: %v", err)
	}

	// Cached reads the same cache path the check wrote (pinned: "snapshot()
	// and the check use the same cache-read path").
	if result, ok := u.Cached(dir, "v0.1.0"); !ok || !result.Available || result.LatestVersion != "v0.2.0" {
		t.Fatalf("Cached = (%+v, %v), want the cached v0.2.0 verdict", result, ok)
	}
	if _, ok := u.Cached(dir, "v9.9.9"); ok {
		t.Error("Cached served a version-mismatched verdict")
	}

	// A frozen wall clock inside the 24h TTL → the repeat check is
	// cache-served (ServedFromCache), the pinned silent-cache input.
	frozen := time.Now()
	u.Now = func() time.Time { return frozen }
	out, err := u.Check(ctx, in)
	if err != nil {
		t.Fatalf("repeat Check: %v", err)
	}
	if !out.ServedFromCache {
		t.Error("repeat check was not cache-served — the Now seam did not reach internal/update")
	}
}

// TestInstallResolvesTargetBeforeNetwork pins the Install delegation:
// an executable with no .app ancestor fails closed with
// unsupported_build before any fetch (internal/update's pinned order).
func TestInstallResolvesTargetBeforeNetwork(t *testing.T) {
	var hits int
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { hits++ })
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	u := &Updater{APIURL: srv.URL + "/latest", HTTPClient: srv.Client()}
	_, err := u.Install(context.Background(), core.UpdateInstallInput{
		ConfigDir:  t.TempDir(),
		Executable: filepath.Join(t.TempDir(), "build", "bin", "coconut"),
	})
	var e *core.UpdateError
	if !errors.As(err, &e) || e.Code != update.CodeUnsupportedBuild {
		t.Fatalf("Install err = %v, want unsupported_build", err)
	}
	if hits != 0 {
		t.Errorf("Install hit the release endpoint %d times before target resolution failed", hits)
	}
}

// TestCheckFailureMapping pins the Check delegation's error mapping
// (#234 review nit), which has two halves:
//
//  1. In-band failures (the only ones Check can hit today): all of
//     internal/update's check-flow failures — network, malformed JSON,
//     unparseable tag, missing assets — travel as available:false +
//     Error code with a NIL Go error (CheckWithMeta's "reserved for
//     programmer errors" discipline), so the delegation must pass them
//     through untouched and the engine classifies them in-envelope.
//  2. The Go-error branch: since CheckWithMeta never returns a non-nil
//     error today, it is pinned directly against the shared mapError
//     the delegation applies — a typed *update.Error (an alias of the
//     shared internal/updateerror type, #265) passes through unchanged,
//     carrying Code/Message/Err 1:1 with a byte-identical envelope
//     rendering, nil maps to nil, and a non-typed error likewise passes
//     through unwrapped.
//
// The wrapped case (a typed error that arrives inside a caller's %w) gets
// its own tests below: TestMapErrorKeepsWrappedTypedErrorChain and
// TestMapErrorPreservesEnvelopeMessage.
func TestCheckFailureMapping(t *testing.T) {
	// 1. End-to-end in-band failure: a 500 releases/latest is silent
	// and in-band — no Go error, no partial outcome.
	mux := http.NewServeMux()
	mux.HandleFunc("/latest", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	u := &Updater{APIURL: srv.URL + "/latest", HTTPClient: srv.Client()}
	out, err := u.Check(context.Background(), core.UpdateCheckInput{
		ConfigDir:      t.TempDir(),
		CurrentVersion: "v0.1.0",
	})
	if err != nil {
		t.Fatalf("Check on a failing endpoint: got Go error %v, want the in-band discipline (nil error)", err)
	}
	if out.ServedFromCache {
		t.Error("failed check was reported cache-served")
	}
	if out.Result.Available || out.Result.Error != update.CodeCheckFailed {
		t.Fatalf("outcome = %+v, want Available:false with the pinned %q in-band code", out.Result, update.CodeCheckFailed)
	}

	// 2. The delegation's mapError applied to a Go error.
	if got := mapError(nil); got != nil {
		t.Errorf("mapError(nil) = %v, want nil", got)
	}
	cause := errors.New("dial tcp: connection refused")
	typed := &update.Error{Code: update.CodeCheckFailed, Message: "cannot fetch latest release", Err: cause}
	mapped := mapError(typed)
	var e *core.UpdateError
	if !errors.As(mapped, &e) {
		t.Fatalf("mapError(*update.Error) = %T (%v), want a *core.UpdateError", mapped, mapped)
	}
	if e.Code != typed.Code || e.Message != typed.Message || e.Err != typed.Err {
		t.Errorf("mapped = %+v, want Code/Message/Err carried 1:1 from %+v", e, typed)
	}
	if mapped.Error() != typed.Error() {
		t.Errorf("envelope rendering diverged: core %q != update %q", mapped.Error(), typed.Error())
	}

	// A non-*update.Error passes through unwrapped (identity preserved).
	plain := errors.New("plain failure")
	if got := mapError(plain); got != plain {
		t.Errorf("mapError(untyped) = %v, want the unwrapped identity", got)
	}
	wrapped := fmt.Errorf("context: %w", plain)
	mappedWrapped := mapError(wrapped)
	if !errors.Is(mappedWrapped, plain) {
		t.Errorf("mapError(wrapped untyped) = %v lost the chain", mappedWrapped)
	}
	if _, isTyped := mappedWrapped.(*core.UpdateError); isTyped {
		t.Errorf("mapError(wrapped untyped) produced a *core.UpdateError, want pass-through")
	}
	if mappedWrapped.Error() != wrapped.Error() {
		t.Errorf("envelope rendering diverged for the pass-through: %q != %q", mappedWrapped.Error(), wrapped.Error())
	}
}

// TestMapErrorKeepsWrappedTypedErrorChain pins the message/chain-fidelity
// half of the mapping: the adapter passes the flow's error through
// unchanged instead of rebuilding a message from only the inner fields
// (#265: the failure contract is single-sourced in internal/updateerror),
// so an already-wrapped typed error keeps its outer context verbatim and
// its own error types stay reachable through the mapping.
func TestMapErrorKeepsWrappedTypedErrorChain(t *testing.T) {
	cause := errors.New("cannot fetch: cause")
	typed := &update.Error{Code: update.CodeDownloadFailed, Message: "cannot fetch latest release", Err: cause}
	// The wrapping context a caller (or a future stage) put around the
	// flow's typed error: it is part of the envelope message and must
	// survive the mapping.
	outer := fmt.Errorf("install stage: %w", typed)

	mapped := mapError(outer)

	// 1. The message is the incoming error's rendering, byte-for-byte —
	// the adapter never re-formats, so no wrapper context is dropped.
	if got, want := mapped.Error(), outer.Error(); got != want {
		t.Errorf("mapped.Error() = %q, want %q", got, want)
	}

	// 2. The flow's error types stay reachable: the adapter passes the
	// chain through untouched, it never severs or replaces it.
	if !errors.Is(mapped, typed) {
		t.Errorf("errors.Is(mapped, typed) = false; the mapping lost the *update.Error identity")
	}
	if !errors.Is(mapped, cause) {
		t.Errorf("errors.Is(mapped, cause) = false; the mapping lost the innermost cause")
	}

	// 3. ...and the code is still classified through the shared typed error
	// the engine's failureCode walks to.
	var e *core.UpdateError
	if !errors.As(mapped, &e) {
		t.Fatalf("errors.As(mapped, &*core.UpdateError) = false; the typed error is not reachable: %T (%v)", mapped, mapped)
	}
	if e.Code != update.CodeDownloadFailed || e.Message != typed.Message || e.Err != cause {
		t.Errorf("classified = %+v, want Code/Message/Err carried 1:1 from %+v", e, typed)
	}

	// 4. The pass-through preserves the incoming error's own dynamic type:
	// the adapter never rebuilds or re-wraps, so the code rides the
	// flow's message, never over it.
	if _, isTyped := mapped.(*core.UpdateError); isTyped {
		t.Errorf("mapError re-wrapped the error into the typed error; want the pass-through preserved")
	}

	// 5. Double wrapping keeps every layer: the rendering is still the
	// incoming message and the code is still classified.
	doubled := fmt.Errorf("stage %d: %w", 2, mapped)
	if got, want := doubled.Error(), "stage 2: "+outer.Error(); got != want {
		t.Errorf("doubled.Error() = %q, want %q", got, want)
	}
	if !errors.Is(doubled, typed) {
		t.Error("errors.Is(doubled, typed) = false; the chain lost the typed error")
	}
}

// TestMapErrorPreservesEnvelopeMessage pins the adapter's contract for the
// UNWRAPPED case at the envelope level: the message the engine renders
// in-envelope is the flow error's own rendering, and the code is
// classified off the shared typed error.
func TestMapErrorPreservesEnvelopeMessage(t *testing.T) {
	e := &update.Error{Code: update.CodeUnsupportedBuild, Message: "running outside a packaged .app bundle"}
	mapped := mapError(e)
	if got, want := mapped.Error(), "update: unsupported_build: running outside a packaged .app bundle"; got != want {
		t.Errorf("mapped.Error() = %q, want %q", got, want)
	}
	var ce *core.UpdateError
	if !errors.As(mapped, &ce) || ce.Code != update.CodeUnsupportedBuild {
		t.Fatalf("mapped = %T (%v), want a chain carrying the unsupported_build code", mapped, mapped)
	}

	// A cause is appended, never replaced.
	withCause := &update.Error{Code: update.CodeInvalidURL, Message: "no cached release URL", Err: errors.New("bad url")}
	mappedCause := mapError(withCause)
	if got, want := mappedCause.Error(), "update: invalid_url: no cached release URL: bad url"; got != want {
		t.Errorf("mappedCause.Error() = %q, want %q", got, want)
	}
}

// TestOpenReleaseWiresBrowserSeam pins that OpenRelease resolves the
// cached release URL and routes the browser hook through the adapter's
// injected seam (no real browser).
func TestOpenReleaseWiresBrowserSeam(t *testing.T) {
	dir := t.TempDir()
	entry := map[string]any{
		"checkedAt":      time.Now().Unix(),
		"currentVersion": "v0.1.0",
		"result":         protocol.UpdateCheckResult{ReleaseURL: "https://example.com/r"},
	}
	b, _ := json.Marshal(entry)
	if err := os.WriteFile(filepath.Join(dir, "update-cache.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}

	var opened []string
	u := &Updater{OpenBrowser: func(url string) error { opened = append(opened, url); return nil }}
	got, err := u.OpenRelease(dir, "")
	if err != nil {
		t.Fatalf("OpenRelease: %v", err)
	}
	if got != "https://example.com/r" || len(opened) != 1 || opened[0] != "https://example.com/r" {
		t.Fatalf("OpenRelease = (%q, opened %v), want the cached URL", got, opened)
	}

	// Missing cache → pinned in-envelope invalid_url, page never opened.
	if _, err := u.OpenRelease(t.TempDir(), ""); err == nil {
		t.Fatal("OpenRelease on a missing cache succeeded")
	} else {
		var e *core.UpdateError
		if !errors.As(err, &e) || e.Code != update.CodeInvalidURL {
			t.Errorf("missing-cache err = %v, want invalid_url", err)
		}
	}
	if len(opened) != 1 {
		t.Errorf("browser hook opened %d urls, want 1", len(opened))
	}
}
