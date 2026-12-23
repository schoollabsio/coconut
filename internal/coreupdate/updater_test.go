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
//     the delegation applies — a typed *update.Error maps to a
//     *core.UpdateError carrying Code/Message/Err 1:1 with a
//     byte-identical envelope rendering, nil maps to nil, and a
//     non-*update.Error passes through unwrapped.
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
