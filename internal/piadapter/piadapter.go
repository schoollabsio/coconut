// Package piadapter wraps the pi sidecar process and its JSONL RPC
// protocol (pi docs/rpc.md). It owns the process lifecycle, command/
// response correlation, and the raw event stream. It deliberately knows
// nothing about coconut's domain; normalization lives in internal/core.
package piadapter

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"
)

// Event is a single non-response JSONL record from pi (agent events,
// extension_ui_request dialogs, etc.). Raw carries the full record for
// the normalizer.
type Event struct {
	Type string // e.g. "agent_start", "message_update", "extension_ui_request"
	Raw  json.RawMessage
}

// Response answers a command sent via Command().
type Response struct {
	ID      string
	Command string
	Success bool
	Data    json.RawMessage
	Err     string
}

// Client is a single pi sidecar session. Not safe to reuse after exit.
// pendingResult is delivered to a command waiter: exactly one of
// resp/err is meaningful. failAllPending uses err; normal routing uses resp.
type pendingResult struct {
	resp Response
	err  error
}

type Client struct {
	stdin  io.WriteCloser
	stdout io.Reader

	writeMu sync.Mutex

	pendingMu sync.Mutex
	pending   map[string]chan pendingResult

	nextID atomic.Uint64

	events      chan Event
	exited      chan struct{}
	exitErr     error
	processDone chan struct{} // closed by cmd.Wait for process-backed clients

	readDone chan struct{}
}

// wireResponse mirrors pi's response envelope on the wire.
type wireResponse struct {
	Type    string          `json:"type"`
	ID      string          `json:"id"`
	Command string          `json:"command"`
	Success bool            `json:"success"`
	Data    json.RawMessage `json:"data"`
	Error   string          `json:"error"`
}

// NewWithPipes builds a Client over existing streams (tests, fakes).
// stdin may be nil if only reading events.
func NewWithPipes(stdin io.WriteCloser, stdout io.Reader) *Client {
	c := &Client{
		stdin:    stdin,
		stdout:   stdout,
		pending:  make(map[string]chan pendingResult),
		events:   make(chan Event, 256),
		exited:   make(chan struct{}),
		readDone: make(chan struct{}),
	}
	go c.readLoop()
	return c
}

// Events returns the raw event stream. Closed when the sidecar exits.
func (c *Client) Events() <-chan Event { return c.events }

// Exited is closed when the read loop ends (process exited or streams
// closed). ExitErr reports why, if known.
func (c *Client) Exited() <-chan struct{} { return c.exited }

func (c *Client) ExitErr() error { return c.exitErr }

// Command sends a pi command and waits for its response. The ctx bounds
// the wait. fields are merged into the command object (e.g. "message"
// for "prompt").
func (c *Client) Command(ctx context.Context, name string, fields map[string]any) (Response, error) {
	id := fmt.Sprintf("c%d", c.nextID.Add(1))

	obj := map[string]any{"type": name, "id": id}
	for k, v := range fields {
		obj[k] = v
	}

	ch := make(chan pendingResult, 1)
	c.pendingMu.Lock()
	if c.isClosedLocked() {
		c.pendingMu.Unlock()
		return Response{}, errors.New("piadapter: sidecar not running")
	}
	c.pending[id] = ch
	c.pendingMu.Unlock()

	if err := c.writeJSON(obj); err != nil {
		c.dropPending(id)
		return Response{}, fmt.Errorf("piadapter: write %s: %w", name, err)
	}

	select {
	case res := <-ch:
		return res.resp, res.err
	case <-ctx.Done():
		c.dropPending(id)
		return Response{}, ctx.Err()
	case <-c.exited:
		return Response{}, errors.New("piadapter: sidecar exited mid-command")
	}
}

// Send writes a fire-and-forget message that expects no response
// (e.g. extension_ui_response).
func (c *Client) Send(obj map[string]any) error {
	return c.writeJSON(obj)
}

func (c *Client) writeJSON(obj any) error {
	if c.stdin == nil {
		return errors.New("piadapter: no stdin")
	}
	b, err := json.Marshal(obj)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err = c.stdin.Write(b)
	return err
}

func (c *Client) dropPending(id string) {
	c.pendingMu.Lock()
	delete(c.pending, id)
	c.pendingMu.Unlock()
}

func (c *Client) isClosedLocked() bool {
	select {
	case <-c.exited:
		return true
	default:
		return false
	}
}

// readLoop decodes JSONL records. Framing per rpc.md: split on '\n'
// only, strip a single trailing '\r'. bufio.Reader.ReadBytes complies.
func (c *Client) readLoop() {
	defer close(c.readDone)
	defer close(c.events)
	defer close(c.exited)
	defer c.failAllPending(errors.New("piadapter: sidecar exited"))

	reader := bufio.NewReaderSize(c.stdout, 1<<20)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			line = trimRecord(line)
			if len(line) > 0 {
				c.route(line)
			}
		}
		if err != nil {
			if err != io.EOF {
				c.exitErr = err
			}
			return
		}
	}
}

func trimRecord(b []byte) []byte {
	for len(b) > 0 && (b[len(b)-1] == '\n' || b[len(b)-1] == '\r') {
		b = b[:len(b)-1]
	}
	return b
}

// route classifies a record as command response (by id) or event.
func (c *Client) route(line []byte) {
	// Cheap classification: responses always carry "type":"response".
	var head struct {
		Type string `json:"type"`
		ID   string `json:"id"`
	}
	if err := json.Unmarshal(line, &head); err != nil {
		// Not valid JSON: surface as a synthetic event so the core can
		// log it without killing the stream.
		c.emit(Event{Type: "malformed_line", Raw: json.RawMessage(strQuote(string(line)))})
		return
	}

	if head.Type == "response" {
		var wr wireResponse
		if err := json.Unmarshal(line, &wr); err != nil {
			c.emit(Event{Type: "malformed_response", Raw: json.RawMessage(strQuote(string(line)))})
			return
		}
		resp := Response{ID: wr.ID, Command: wr.Command, Success: wr.Success, Data: wr.Data, Err: wr.Error}
		c.pendingMu.Lock()
		ch, ok := c.pending[wr.ID]
		if ok {
			delete(c.pending, wr.ID)
		}
		c.pendingMu.Unlock()
		if ok {
			ch <- pendingResult{resp: resp}
		}
		// Responses for ids we are not waiting on (e.g. aborted waits)
		// are dropped by design.
		return
	}

	c.emit(Event{Type: head.Type, Raw: json.RawMessage(append([]byte(nil), line...))})
}

func (c *Client) emit(ev Event) {
	select {
	case c.events <- ev:
	default:
		// Never block the read loop; a full channel means the core is
		// wedged. Drop is preferable to deadlock; core resyncs via
		// snapshot on sequence gaps anyway.
	}
}

func (c *Client) failAllPending(err error) {
	c.pendingMu.Lock()
	defer c.pendingMu.Unlock()
	for id, ch := range c.pending {
		ch <- pendingResult{err: err}
		delete(c.pending, id)
	}
}

// Close terminates the sidecar (if it owns a process) and closes stdin.
func (c *Client) Close() error {
	if c.stdin != nil {
		_ = c.stdin.Close()
	}
	return nil
}

// WaitForExit waits for a process-backed sidecar to finish, or for a pipe-backed
// test client to close its output stream. It returns false when the timeout
// expires, allowing the caller to decide whether a forced kill is necessary.
//
// It waits on processDone (closed by cmd.Wait), not exited (closed by
// readLoop): per os/exec, Wait may close the stdout pipe before the read
// loop drains it, so "process exited" does not strictly mean "readers
// drained". For the graceful-stop use case the important flush is pi's own
// transcript write, which completes before the process exits.
func (c *Client) WaitForExit(timeout time.Duration) bool {
	done := c.processDone
	if done == nil {
		done = c.exited
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

func strQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// ---------------------------------------------------------------------------
// Process-backed client
// ---------------------------------------------------------------------------

// ProcessConfig describes how to launch the sidecar.
type ProcessConfig struct {
	Binary string   // path to pi binary (bundled coconut-pi or system "pi")
	Args   []string // full argument list (see LaunchArgs)
	Env    []string // extra environment (merged over os.Environ by caller)
	Dir    string   // working directory (the workspace)
}

// StartProcess spawns the sidecar and returns a ready Client plus the
// underlying cmd for lifecycle management.
func StartProcess(cfg ProcessConfig, extraEnv []string) (*Client, *exec.Cmd, error) {
	cmd := exec.Command(cfg.Binary, cfg.Args...)
	cmd.Dir = cfg.Dir
	cmd.Env = extraEnv

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, nil, fmt.Errorf("piadapter: stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, nil, fmt.Errorf("piadapter: stdout pipe: %w", err)
	}
	// Stderr is inherited for now (useful during development); pi writes
	// only protocol JSON to stdout, so this is safe.

	if err := cmd.Start(); err != nil {
		return nil, nil, fmt.Errorf("piadapter: start %s: %w", cfg.Binary, err)
	}

	c := NewWithPipes(stdin, stdout)
	c.processDone = make(chan struct{})
	go func() {
		err := cmd.Wait()
		if err != nil {
			c.exitErr = err
		}
		close(c.processDone)
		// readLoop closing exited is the authoritative signal for readers.
	}()
	return c, cmd, nil
}
