package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

// The update.* commands are manager-level (issue #102): they must route
// in App.Command BEFORE the window lookup — a request with NO calling
// window still gets a well-formed envelope. These tests pin the routing
// + envelope discipline only; the check/install behavior lives in
// internal/update.

// withIsolatedConfigDir points the update cache/helper log at a temp dir
// (core.ConfigDir honors COCONUT_CONFIG_DIR).
func withIsolatedConfigDir(t *testing.T) {
	t.Helper()
	t.Setenv("COCONUT_CONFIG_DIR", filepath.Join(t.TempDir(), "coconut"))
}

// TestCommandUpdateCheckDevVersionNoNetwork: a dev-stamped build is a
// silent no-op — available:false, error "not a release", no network,
// no cache write — and it routes without a calling window.
func TestCommandUpdateCheckDevVersionNoNetwork(t *testing.T) {
	withIsolatedConfigDir(t)
	old := version
	version = "dev"
	defer func() { version = old }()

	a := NewApp(nil)
	// No calling window in ctx — manager-level commands must not care.
	raw := a.Command(context.Background(), `{"id":"upd-1","name":"update.check"}`)

	var resp protocol.CommandResponse
	if err := json.Unmarshal([]byte(raw), &resp); err != nil {
		t.Fatalf("unmarshal response: %v (raw: %s)", err, raw)
	}
	if !resp.OK {
		t.Fatalf("expected ok response, got: %s", raw)
	}
	if resp.CommandID != "upd-1" {
		t.Errorf("commandId = %q, want upd-1", resp.CommandID)
	}
	b, _ := json.Marshal(resp.Payload)
	var result protocol.UpdateCheckResult
	if err := json.Unmarshal(b, &result); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if result.Available || result.Error != "not a release" {
		t.Errorf("result = %+v, want available:false error:%q", result, "not a release")
	}
	if result.CurrentVersion != "dev" {
		t.Errorf("currentVersion = %q, want dev", result.CurrentVersion)
	}
	// No cache written for a dev build.
	entries, _ := os.ReadDir(os.Getenv("COCONUT_CONFIG_DIR"))
	if len(entries) != 0 {
		t.Errorf("dev check wrote files: %v", entries)
	}
}

// TestCommandUpdateMalformedEnvelopes: malformed update.* envelopes get
// not-ready-style in-envelope errors (never a Go error, never a panic).
func TestCommandUpdateMalformedEnvelopes(t *testing.T) {
	withIsolatedConfigDir(t)
	a := NewApp(nil)
	cases := []struct {
		name string
		req  string
	}{
		{"not json", `{{{`},
		{"bad payload on update.check", `{"id":"upd-2","name":"update.check","payload":[1,2]}`},
		{"bad payload on update.open_release", `{"id":"upd-3","name":"update.open_release","payload":"nope"}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := a.Command(context.Background(), tc.req)
			var resp protocol.CommandResponse
			if err := json.Unmarshal([]byte(raw), &resp); err != nil {
				t.Fatalf("unmarshal response: %v (raw: %s)", err, raw)
			}
			if resp.OK || resp.Error == nil || resp.Error.Code != "not_ready" {
				t.Errorf("raw = %s, want not_ready error envelope", raw)
			}
		})
	}
}

// TestCommandUpdateCheckFailureIsInBand: with a stamped release version
// and an unreachable API, the check stays silent — available:false with
// the check_failed code, ok:true envelope (domain failures are
// in-band, never transport errors). The endpoint is redirected via the
// test seam (COCONUT_UPDATE_API_URL) so the test never touches the
// network.
func TestCommandUpdateCheckFailureIsInBand(t *testing.T) {
	withIsolatedConfigDir(t)
	t.Setenv("COCONUT_UPDATE_API_URL", "http://127.0.0.1:1/latest") // connection refused
	old := version
	version = "v0.1.0"
	defer func() { version = old }()

	a := NewApp(nil)
	raw := a.Command(context.Background(), `{"id":"upd-4","name":"update.check","payload":{"force":true}}`)
	var resp protocol.CommandResponse
	if err := json.Unmarshal([]byte(raw), &resp); err != nil {
		t.Fatalf("unmarshal response: %v (raw: %s)", err, raw)
	}
	if !resp.OK {
		t.Fatalf("expected ok envelope, got: %s", raw)
	}
	b, _ := json.Marshal(resp.Payload)
	var result protocol.UpdateCheckResult
	if err := json.Unmarshal(b, &result); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if result.Available || result.Error != "check_failed" {
		t.Errorf("result = %+v, want available:false error:check_failed", result)
	}
}

// TestCommandUpdateOpenReleaseInvalidURL: a non-http(s) URL is an
// in-envelope invalid_url error; nothing is opened.
func TestCommandUpdateOpenReleaseInvalidURL(t *testing.T) {
	withIsolatedConfigDir(t)
	a := NewApp(nil)
	raw := a.Command(context.Background(), `{"id":"upd-5","name":"update.open_release","payload":{"url":"file:///etc/passwd"}}`)
	var resp protocol.CommandResponse
	if err := json.Unmarshal([]byte(raw), &resp); err != nil {
		t.Fatalf("unmarshal response: %v (raw: %s)", err, raw)
	}
	if resp.OK || resp.Error == nil || resp.Error.Code != "invalid_url" {
		t.Errorf("raw = %s, want invalid_url error envelope", raw)
	}
}