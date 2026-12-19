package main

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

// TestCommandAppVersion asserts the manager-level app.version handler
// returns the stamped main.version verbatim (issue #100). The stamp is set
// via ldflags (-X main.version=...) at package time; this test simulates a
// stamped build by assigning the var directly.
func TestCommandAppVersion(t *testing.T) {
	stamped := "v9.9.9-abc1234-dev"
	old := version
	version = stamped
	defer func() { version = old }()

	a := NewApp(nil)
	// app.version is window-independent: no calling window in ctx.
	raw := a.Command(context.Background(), `{"id":"cmd-1","name":"app.version"}`)

	var resp protocol.CommandResponse
	if err := json.Unmarshal([]byte(raw), &resp); err != nil {
		t.Fatalf("unmarshal response: %v (raw: %s)", err, raw)
	}
	if !resp.OK {
		t.Fatalf("expected ok response, got: %s", raw)
	}
	if resp.CommandID != "cmd-1" {
		t.Errorf("commandId = %q, want %q", resp.CommandID, "cmd-1")
	}
	payload, ok := resp.Payload.(map[string]any)
	if !ok {
		t.Fatalf("payload is not a JSON object: %#v", resp.Payload)
	}
	if got := payload["version"]; got != stamped {
		t.Errorf("payload.version = %v, want %q", got, stamped)
	}
}

// TestCommandAppVersionDefault checks the un-stamped fallback: a plain
// `go build` (no ldflags) reports the source default.
func TestCommandAppVersionDefault(t *testing.T) {
	old := version
	version = "dev"
	defer func() { version = old }()

	a := NewApp(nil)
	raw := a.Command(context.Background(), `{"id":"cmd-2","name":"app.version"}`)
	if want := `{"type":"command_response","commandId":"cmd-2","ok":true,"payload":{"version":"dev"}}`; raw != want {
		t.Errorf("raw response mismatch:\n got: %s\nwant: %s", raw, want)
	}
}
