package core

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jschool/coconut/internal/protocol"
	"github.com/jschool/coconut/internal/wire"
)

// ---------------------------------------------------------------------------
// Unit tests for the shared sidecar guard and response helpers.
//
// They pin the three guarantees the extraction has to keep: the guard reports
// what the inline condition it replaced reported, the pi_not_running envelope
// carries the caller's message, and the sidecar-start response delivers
// exactly one answer on the command channel.
// ---------------------------------------------------------------------------

func sidecarCommand() protocol.Command {
	return protocol.Command{Type: "command", ID: "s1", Name: protocol.CmdSessionRestore}
}

// decodeCommandResponse decodes one raw command response, failing the test on
// malformed JSON so a wrong shape can never pass as a missing assertion.
func decodeCommandResponse(t *testing.T, raw []byte) protocol.CommandResponse {
	t.Helper()
	var resp protocol.CommandResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		t.Fatalf("response is not JSON: %v (%s)", err, raw)
	}
	return resp
}

// TestPiRunningMatchesTheReplacedCondition pins the equivalence the refactor
// relies on: piRunning returns exactly what the inline `e.piUp && e.pi != nil`
// check it replaced returned, in every state the two flags can be in. The two
// assignment sites in sidecar.go set both together, so the mismatched states
// below are unreachable in production; pinning them documents that the helper
// is a straight substitution and not a new answer.
func TestPiRunningMatchesTheReplacedCondition(t *testing.T) {
	tests := []struct {
		name    string
		up      bool
		client  SidecarClient
		want    bool
		matches bool
	}{
		{name: "up with a client", up: true, client: newFakeSidecar(), want: true},
		{name: "down without a client", up: false, want: false},
		{name: "up flag, client cleared", up: true, want: false},
		{name: "client, down flag", client: newFakeSidecar(), want: false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			e := &Engine{piUp: tt.up, pi: tt.client}
			// The condition the guard sites used to restate, verbatim.
			inline := e.piUp && e.pi != nil
			if got := e.piRunning(); got != inline {
				t.Fatalf("piRunning() = %v, want the inline condition's %v", got, inline)
			}
			if got := e.piRunning(); got != tt.want {
				t.Fatalf("piRunning() = %v, want %v", got, tt.want)
			}
		})
	}
}

// TestRequirePiUpRespondsWithTheCallersMessage pins the guard's contract: down
// means one pi_not_running envelope carrying the caller's message and nothing
// else, and an up sidecar answers on the channel and lets the handler run.
func TestRequirePiUpRespondsWithTheCallersMessage(t *testing.T) {
	const message = "agent sidecar is not running"

	t.Run("down responds pi_not_running with the caller's message", func(t *testing.T) {
		e := &Engine{}
		respond := make(chan []byte, 1)
		if e.requirePiUp(sidecarCommand(), respond, message) {
			t.Fatal("requirePiUp reported the sidecar up with no client installed")
		}
		select {
		case raw := <-respond:
			resp := decodeCommandResponse(t, raw)
			if resp.OK {
				t.Fatal("the down path responded OK")
			}
			if resp.Error == nil || resp.Error.Code != "pi_not_running" {
				t.Fatalf("error = %+v, want code pi_not_running", resp.Error)
			}
			if resp.Error.Message != message {
				t.Fatalf("error message = %q, want the caller's %q", resp.Error.Message, message)
			}
		default:
			t.Fatal("the down path responded nothing")
		}
		select {
		case extra := <-respond:
			t.Fatalf("the down path delivered a second response: %s", extra)
		default:
		}
	})

	t.Run("a second message variant travels verbatim", func(t *testing.T) {
		const variant = "agent sidecar is not running (pick a workspace first)"
		e := &Engine{}
		respond := make(chan []byte, 1)
		if e.requirePiUp(sidecarCommand(), respond, variant) {
			t.Fatal("requirePiUp reported the sidecar up with no client installed")
		}
		resp := decodeCommandResponse(t, <-respond)
		if resp.Error == nil || resp.Error.Code != "pi_not_running" {
			t.Fatalf("error = %+v, want code pi_not_running", resp.Error)
		}
		if resp.Error.Message != variant {
			t.Fatalf("error message = %q, want %q", resp.Error.Message, variant)
		}
	})

	t.Run("up reports up and answers nothing", func(t *testing.T) {
		e := &Engine{piUp: true, pi: newFakeSidecar()}
		respond := make(chan []byte, 1)
		if !e.requirePiUp(sidecarCommand(), respond, message) {
			t.Fatal("requirePiUp reported the sidecar down with a client installed")
		}
		select {
		case raw := <-respond:
			t.Fatalf("the up path answered on the channel: %s", raw)
		default:
		}
	})
}

// TestAgentIdentityPayloadShapes pins the two wire shapes the helper builds:
// session.restore answers report the workspace state alongside the agent
// identity, agent.open and agent.reset answers report the identity alone.
func TestAgentIdentityPayloadShapes(t *testing.T) {
	s := newDomainState()
	s.agentName = "Frontend Agent"
	s.agentSlug = "frontend-agent"
	e := &Engine{state: s}

	withFlag := e.agentIdentityPayload(true)
	if v, ok := withFlag["needsWorkspace"].(bool); !ok || v {
		t.Fatalf("payload[needsWorkspace] = %#v, want the flag present and false", withFlag["needsWorkspace"])
	}
	withoutFlag := e.agentIdentityPayload(false)
	if _, ok := withoutFlag["needsWorkspace"]; ok {
		t.Fatal("the identity-only payload carries a needsWorkspace key")
	}
	for name, payload := range map[string]map[string]any{"with flag": withFlag, "identity only": withoutFlag} {
		if got := payload["agentName"]; got != "Frontend Agent" {
			t.Fatalf("%s: agentName = %#v", name, got)
		}
		if got := payload["agentSlug"]; got != "frontend-agent" {
			t.Fatalf("%s: agentSlug = %#v", name, got)
		}
	}
}

// TestStartSidecarAndRespondDeliversTheBuildersBytes pins the helper's contract
// on both legs: a failed start answers pi_start_failed and never runs the
// caller's success builder, and a successful start delivers exactly the bytes
// that builder returned.
func TestStartSidecarAndRespondDeliversTheBuildersBytes(t *testing.T) {
	newEngine := func(t *testing.T, factory SidecarFactory) *Engine {
		t.Helper()
		engine, err := NewEngine(EngineConfig{
			ConfigDir: t.TempDir(),
			Emit:      func(any) {},
			Updater:   noopUpdater{},
			LaunchSpecBuilder: func(_ EngineConfig, _ Settings, _ string, _ string, _ string, _ string) wire.LaunchSpec {
				return newSentinelSpec()
			},
			SidecarFactory: factory,
		})
		if err != nil {
			t.Fatalf("NewEngine: %v", err)
		}
		return engine
	}

	t.Run("a failed start answers pi_start_failed", func(t *testing.T) {
		// No workspace is configured, so the start fails before anything is
		// launched: the failure has to travel on the command channel.
		engine := newEngine(t, func(wire.LaunchSpec) (SidecarClient, *os.Process, error) {
			t.Fatal("the sidecar factory was consulted without a workspace")
			return nil, nil, nil
		})
		built := false
		respond := make(chan []byte, 1)
		engine.startSidecarAndRespond(sidecarCommand(), respond, "primary", "", false, func() []byte {
			built = true
			return []byte(`{"sentinel":"identity"}`)
		})
		select {
		case raw := <-respond:
			resp := decodeCommandResponse(t, raw)
			if resp.OK {
				t.Fatal("a failed start responded OK")
			}
			if resp.Error == nil || resp.Error.Code != "pi_start_failed" {
				t.Fatalf("error = %+v, want code pi_start_failed", resp.Error)
			}
			if resp.Error.Message != "no workspace configured" {
				t.Fatalf("error message = %q, want the start failure", resp.Error.Message)
			}
		default:
			t.Fatal("a failed start answered nothing on the channel")
		}
		if built {
			t.Fatal("the success builder ran for a failed start")
		}
	})

	t.Run("a successful start delivers the builder's bytes", func(t *testing.T) {
		workspace := t.TempDir()
		var mu sync.Mutex
		var clients []SidecarClient
		engine := newEngine(t, func(wire.LaunchSpec) (SidecarClient, *os.Process, error) {
			mu.Lock()
			defer mu.Unlock()
			client := newFakeSidecar()
			clients = append(clients, client)
			return client, nil, nil
		})
		// The workspace is set before the actor starts, so the helper runs
		// against fully-initialized state on a running engine.
		engine.state.workspacePath = workspace

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		go engine.Run(ctx)
		defer engine.Shutdown()

		const sentinel = `{"sentinel":"identity"}`
		built := false
		respond := make(chan []byte, 1)
		engine.startSidecarAndRespond(sidecarCommand(), respond, "primary", "", false, func() []byte {
			built = true
			return []byte(sentinel)
		})
		var raw []byte
		select {
		case raw = <-respond:
		case <-time.After(10 * time.Second):
			t.Fatal("the start never delivered a response")
		}
		if !built {
			t.Fatal("the success builder never ran")
		}
		if string(raw) != sentinel {
			t.Fatalf("response = %s, want the builder's bytes %s", raw, sentinel)
		}
		select {
		case extra := <-respond:
			t.Fatalf("the helper delivered a second response: %s", extra)
		default:
		}
		mu.Lock()
		launched := len(clients)
		mu.Unlock()
		if launched != 1 {
			t.Fatalf("sidecar factory called %d times, want 1", launched)
		}
	})
}

// ---------------------------------------------------------------------------
// Unit tests for the shared pi-result helper (issue #266): the "pi result"
// contract is owned by one function — the "pi_internal_error" envelope with
// the errString(err, resp.Err) precedence on failure, and respondOK with the
// caller-supplied payload on success.
// ---------------------------------------------------------------------------

// piResultCommand builds the command the helper stamps into every envelope.
func piResultCommand(id string) protocol.Command {
	return protocol.Command{Type: "command", ID: id, Name: protocol.CmdAgentReset}
}

// TestPiResultFailurePaths pins the failure contract: each failure answers
// one "pi_internal_error" envelope whose message follows the
// errString(err, resp.Err) precedence, and the success payload is never
// built into the response.
func TestPiResultFailurePaths(t *testing.T) {
	t.Run("transport failure prefers the error text", func(t *testing.T) {
		// A transport error wins over resp.Err: errString gives the error
		// precedence, so the RPC error text never appears in the envelope.
		transport := errors.New("sidecar exited")
		got := decodeCommandResponse(t, piResult(piResultCommand("t1"),
			wire.SidecarResponse{Success: false, Err: "rpc failure"}, transport,
			map[string]any{"agentName": "never"}))
		if got.OK {
			t.Fatal("a transport failure was reported as OK")
		}
		if got.Error == nil || got.Error.Code != "pi_internal_error" {
			t.Fatalf("error = %+v, want code pi_internal_error", got.Error)
		}
		if got.Error.Message != "sidecar exited" {
			t.Fatalf("error message = %q, want the transport error text", got.Error.Message)
		}
	})

	t.Run("rpc failure travels with the error text", func(t *testing.T) {
		got := decodeCommandResponse(t, piResult(piResultCommand("t2"),
			wire.SidecarResponse{Success: false, Err: "model unavailable"}, nil, nil))
		if got.OK {
			t.Fatal("an rpc failure was reported as OK")
		}
		if got.Error == nil || got.Error.Code != "pi_internal_error" {
			t.Fatalf("error = %+v, want code pi_internal_error", got.Error)
		}
		if got.Error.Message != "model unavailable" {
			t.Fatalf("error message = %q, want the rpc error text", got.Error.Message)
		}
	})

	t.Run("empty error text is carried verbatim", func(t *testing.T) {
		// An rpc failure with no error text answers an empty message — the
		// helper does not invent a fallback (the one site that needs one,
		// thinkingGetResponse, keeps its own contract).
		got := decodeCommandResponse(t, piResult(piResultCommand("t3"),
			wire.SidecarResponse{Success: false}, nil, nil))
		if got.OK {
			t.Fatal("a failed rpc was reported as OK")
		}
		if got.Error == nil || got.Error.Code != "pi_internal_error" {
			t.Fatalf("error = %+v, want code pi_internal_error", got.Error)
		}
		if got.Error.Message != "" {
			t.Fatalf("error message = %q, want the empty errString result", got.Error.Message)
		}
	})
}

// TestPiResultSuccessPaths pins the success contract: a successful result
// answers respondOK with exactly the caller-supplied payload, for both the
// non-nil (agent.reset, agent.thinking.set) and nil (agent.rename,
// agent.cancel) shapes.
func TestPiResultSuccessPaths(t *testing.T) {
	t.Run("a caller payload travels verbatim", func(t *testing.T) {
		got := decodeCommandResponse(t, piResult(piResultCommand("t4"),
			wire.SidecarResponse{Success: true}, nil,
			protocol.ThinkingSetPayload{Level: "high"}))
		if !got.OK || got.Error != nil {
			t.Fatalf("a successful result was rejected: %+v", got.Error)
		}
		payload, ok := got.Payload.(map[string]any)
		if !ok {
			t.Fatalf("payload = %#v, want the caller's object", got.Payload)
		}
		if payload["level"] != "high" {
			t.Fatalf("payload = %+v, want level high", payload)
		}
	})

	t.Run("a nil payload acknowledges without one", func(t *testing.T) {
		got := decodeCommandResponse(t, piResult(piResultCommand("t5"),
			wire.SidecarResponse{Success: true}, nil, nil))
		if !got.OK || got.Error != nil {
			t.Fatalf("a successful result was rejected: %+v", got.Error)
		}
		// omitempty drops the absent payload key entirely, so the decoded
		// response carries no payload field at all.
		if got.Payload != nil {
			t.Fatalf("payload = %#v, want an absent payload", got.Payload)
		}
	})
}
