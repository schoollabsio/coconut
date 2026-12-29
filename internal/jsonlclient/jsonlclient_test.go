package jsonlclient

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"
)

// testResponse is the response record the fakes below speak.
type testResponse struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}

// classifyByID routes records that carry the "response" envelope type
// (resolved by id) and treats everything else as an event, mirroring the
// piadapter hook.
func classifyByID(line []byte) ClassResult[testResponse] {
	var head struct {
		Type string `json:"type"`
		ID   string `json:"id"`
	}
	if err := json.Unmarshal(line, &head); err != nil {
		return ClassResult[testResponse]{}
	}
	if head.Type != "response" {
		return ClassResult[testResponse]{}
	}
	var resp testResponse
	if err := json.Unmarshal(line, &resp); err != nil {
		return ClassResult[testResponse]{}
	}
	return ClassResult[testResponse]{IsResponse: true, ID: resp.ID, Response: resp}
}

// testPeer is an in-process stand-in for the remote end of the JSONL
// protocol: it captures what the client writes (on a channel) and lets the
// test write back the lines the client reads.
type testPeer struct {
	client     *Client[testResponse]
	toClient   *io.PipeReader // peer's read-end: the client's stdin
	fromClient *io.PipeWriter // peer's write-end: the client's stdout
	writeBuf   chan string
}

func newTestPeer(t *testing.T, idPrefix string) *testPeer {
	t.Helper()
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	p := &testPeer{
		writeBuf:   make(chan string, 64),
		toClient:   stdinR,
		fromClient: stdoutW,
	}
	p.client = NewWithPipes(Config[testResponse]{
		Prefix:         "test: ",
		NotRunning:     "not running",
		MidCommandExit: "exited mid-command",
		Exited:         "exited",
		IDPrefix:       idPrefix,
		Classify:       classifyByID,
	}, stdinW, stdoutR)
	go func() {
		reader := bufio.NewReader(p.toClient)
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				close(p.writeBuf)
				return
			}
			p.writeBuf <- strings.TrimRight(line, "\r\n")
		}
	}()
	t.Cleanup(func() {
		_ = p.client.Close()
		_ = p.toClient.Close()
		_ = p.fromClient.Close()
	})
	return p
}

func (p *testPeer) nextWrite(t *testing.T) string {
	t.Helper()
	select {
	case line, ok := <-p.writeBuf:
		if !ok {
			t.Fatal("client stdin closed unexpectedly")
		}
		return line
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for client write")
		return ""
	}
}

func (p *testPeer) emit(t *testing.T, line string) {
	t.Helper()
	if _, err := io.WriteString(p.fromClient, line+"\n"); err != nil {
		t.Fatalf("emit: %v", err)
	}
}

func TestCommandRequestObjectConstruction(t *testing.T) {
	p := newTestPeer(t, "c")

	type result struct {
		resp testResponse
		err  error
	}
	respCh := make(chan result, 1)
	go func() {
		resp, err := p.client.Command(context.Background(), "prompt", map[string]any{"message": "hi"})
		respCh <- result{resp, err}
	}()

	sent := p.nextWrite(t)
	var cmd map[string]any
	if err := json.Unmarshal([]byte(sent), &cmd); err != nil {
		t.Fatalf("sent command not JSON: %v", err)
	}
	if cmd["type"] != "prompt" {
		t.Fatalf("command type = %v, want prompt", cmd["type"])
	}
	if id, _ := cmd["id"].(string); id != "c1" {
		t.Fatalf("command id = %v, want c1 (first auto id for prefix c)", cmd["id"])
	}
	if msg, _ := cmd["message"].(string); msg != "hi" {
		t.Fatalf("command message = %v, want hi", cmd["message"])
	}

	p.emit(t, `{"type":"response","id":"c1"}`)
	select {
	case res := <-respCh:
		if res.err != nil {
			t.Fatalf("command: %v", res.err)
		}
		if res.resp.ID != "c1" || res.resp.Type != "response" {
			t.Fatalf("bad response: %+v", res.resp)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("command never resolved")
	}
}

func TestCommandFieldMergeOrder(t *testing.T) {
	p := newTestPeer(t, "c")

	// Fields are merged on top of the generated {"type": name, "id": id}
	// object, so a field colliding with "type" wins in the written record
	// while the correlation id stays the auto-generated one.
	resCh := make(chan map[string]any, 1)
	go func() {
		_, _ = p.client.Command(context.Background(), "prompt", map[string]any{"type": "not-a-type"})
		resCh <- nil
	}()

	sent := p.nextWrite(t)
	var cmd map[string]any
	if err := json.Unmarshal([]byte(sent), &cmd); err != nil {
		t.Fatalf("sent command not JSON: %v", err)
	}
	if cmd["type"] != "not-a-type" {
		t.Fatalf("command type = %v, want not-a-type (fields must win over name)", cmd["type"])
	}
	if id, _ := cmd["id"].(string); id != "c1" {
		t.Fatalf("command id = %v, want c1", cmd["id"])
	}

	p.emit(t, `{"type":"response","id":"c1"}`)
	select {
	case <-resCh:
	case <-time.After(2 * time.Second):
		t.Fatal("command never resolved")
	}
}

func TestCommandIDPassthrough(t *testing.T) {
	p := newTestPeer(t, "c")

	done := make(chan testResponse, 1)
	go func() {
		resp, err := p.client.CommandID(context.Background(), "fixed-id", "status", nil)
		if err != nil {
			done <- testResponse{Type: "error"}
			return
		}
		done <- resp
	}()

	sent := p.nextWrite(t)
	var cmd map[string]any
	if err := json.Unmarshal([]byte(sent), &cmd); err != nil {
		t.Fatalf("sent command not JSON: %v", err)
	}
	if cmd["type"] != "status" {
		t.Fatalf("command type = %v, want status", cmd["type"])
	}
	if id, _ := cmd["id"].(string); id != "fixed-id" {
		t.Fatalf("command id = %v, want fixed-id (caller-chosen id must pass through)", cmd["id"])
	}

	p.emit(t, `{"type":"response","id":"fixed-id"}`)
	select {
	case resp := <-done:
		if resp.Type != "response" {
			t.Fatalf("bad response: %+v", resp)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("command never resolved")
	}
}

func TestCommandIDEmptyFallsBackToAutoGeneration(t *testing.T) {
	p := newTestPeer(t, "c")

	// An empty id in CommandID must fall back to the auto-generation
	// scheme ("c%d") with the configured prefix, and the counter must
	// keep advancing across calls.
	for _, tt := range []struct {
		callID string
		wantID string
	}{
		{callID: "", wantID: "c1"},
		{callID: "explicit", wantID: "explicit"},
		{callID: "", wantID: "c2"},
	} {
		ch := make(chan error, 1)
		go func() {
			_, err := p.client.CommandID(context.Background(), tt.callID, "status", nil)
			ch <- err
		}()

		sent := p.nextWrite(t)
		var cmd map[string]any
		if err := json.Unmarshal([]byte(sent), &cmd); err != nil {
			t.Fatalf("sent command not JSON: %v", err)
		}
		if id, _ := cmd["id"].(string); id != tt.wantID {
			t.Fatalf("command id = %v, want %v", cmd["id"], tt.wantID)
		}

		p.emit(t, `{"type":"response","id":"`+tt.wantID+`"}`)
		select {
		case err := <-ch:
			if err != nil {
				t.Fatalf("command %q: %v", tt.callID, err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("command %q never resolved", tt.callID)
		}
	}
}

func TestCommandNotRunning(t *testing.T) {
	p := newTestPeer(t, "c")

	// Closing the client's stdout ends the read loop; once it has ended,
	// a Command must fail with the configured "not running" error.
	if err := p.fromClient.Close(); err != nil {
		t.Fatal(err)
	}
	<-p.client.Exited()

	_, err := p.client.Command(context.Background(), "get_state", nil)
	if err == nil || err.Error() != "test: not running" {
		t.Fatalf("Command() error = %v, want %q", err, "test: not running")
	}
}

func TestCommandFailsOnPeerExit(t *testing.T) {
	p := newTestPeer(t, "c")

	errCh := make(chan error, 1)
	go func() {
		_, err := p.client.Command(context.Background(), "get_state", nil)
		errCh <- err
	}()
	p.nextWrite(t) // command in flight: the peer has read the request

	// Simulate the peer's output closing while the command is in flight.
	_ = p.fromClient.Close()

	select {
	case <-p.client.Exited():
	case <-time.After(2 * time.Second):
		t.Fatal("Exited never closed")
	}
	select {
	case err := <-errCh:
		if err == nil {
			t.Fatal("pending command should fail on exit")
		}
		// The exit signal races the delivery of the pending error, so
		// either configured exit phrasing is acceptable; both mean the
		// command failed.
		switch err.Error() {
		case "test: exited", "test: exited mid-command":
		default:
			t.Fatalf("unexpected error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("pending command never resolved after exit")
	}
}

// sameSet reports whether a and b contain the same elements, ignoring
// order (duplicates must match). MergedEnv appends override entries in
// map order, so tests compare unordered.
func sameSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	counts := map[string]int{}
	for _, s := range a {
		counts[s]++
	}
	for _, s := range b {
		counts[s]--
		if counts[s] < 0 {
			return false
		}
	}
	return true
}

func TestMergedEnv(t *testing.T) {
	tests := []struct {
		name  string
		base  []string
		extra []string
		want  []string
	}{
		{
			name:  "nil inputs",
			base:  nil,
			extra: nil,
			want:  []string{},
		},
		{
			name:  "base kept, extra appended",
			base:  []string{"A=1", "B=2"},
			extra: []string{"C=3"},
			want:  []string{"A=1", "B=2", "C=3"},
		},
		{
			name:  "extra overrides same key without duplicating",
			base:  []string{"A=1", "B=2"},
			extra: []string{"A=9"},
			want:  []string{"B=2", "A=9"},
		},
		{
			name:  "duplicate base keys removed when overridden",
			base:  []string{"A=1", "A=2", "B=3"},
			extra: []string{"A=9"},
			want:  []string{"B=3", "A=9"},
		},
		{
			name:  "malformed extra entries are silently dropped",
			base:  []string{"A=1"},
			extra: []string{"noequals", "=novalue", "D=4"},
			want:  []string{"A=1", "D=4"},
		},
		{
			name:  "malformed base entries pass through unchanged",
			base:  []string{"noequals", "=novalue", "A=1"},
			extra: nil,
			want:  []string{"noequals", "=novalue", "A=1"},
		},
		{
			name:  "empty extra is a copy of base",
			base:  []string{"A=1", "B=2"},
			extra: []string{},
			want:  []string{"A=1", "B=2"},
		},
		{
			name:  "empty key in extra is dropped",
			base:  nil,
			extra: []string{"=v"},
			want:  []string{},
		},
		{
			name:  "extra overrides absent key",
			base:  nil,
			extra: []string{"A=1", "B=2"},
			want:  []string{"A=1", "B=2"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := MergedEnv(tt.base, tt.extra)
			if !sameSet(got, tt.want) {
				t.Errorf("MergedEnv(%q, %q) = %q, want unordered-equal to %q",
					tt.base, tt.extra, got, tt.want)
			}
		})
	}
}

func TestTrimLine(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want string
	}{
		{name: "single newline", in: "x\n", want: "x"},
		{name: "newline carriage return", in: "x\r\n", want: "x"},
		{name: "multiple trailing newlines and CRs are all stripped", in: "x\r\n\n\r", want: "x"},
		{name: "no trailing newline", in: "x", want: "x"},
		{name: "interior newlines preserved", in: "a\nb\n", want: "a\nb"},
		{name: "all newline bytes yields empty", in: "\n\r\n", want: ""},
		{name: "empty input", in: "", want: ""},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := string(trimLine([]byte(tt.in)))
			if got != tt.want {
				t.Errorf("trimLine(%q) = %q, want %q", tt.in, got, tt.want)
			}
		})
	}
}
