// Package jsonlclient implements the JSONL RPC client mechanics shared by
// the pi sidecar adapter (internal/piadapter) and the login-helper driver
// (internal/pilogin): pipe-backed framing, the write mutex, command/response
// correlation, the read loop, process spawn + exit handling, and the
// environment-merge helper.
//
// The one protocol-specific piece is the classification hook: each consumer
// supplies a Config.Classify function that decides, for one raw JSONL line,
// whether it resolves a pending request (and what the decoded response is)
// or is an event to surface on the event stream. Everything else here is
// identical across both protocols.
package jsonlclient

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Event is a single non-response JSONL record. Raw carries the full record
// for the consumer's normalizer.
type Event struct {
	Type string // protocol-specific, e.g. "agent_start", "ready", "notify"
	Raw  json.RawMessage
}

// ClassResult is the output of a protocol-specific classification hook.
//
// When IsResponse is true, ID names the pending request to resolve and
// Response is the decoded response delivered to its waiter. Otherwise Event
// (if non-nil) is emitted on the event stream; a nil Event means the record
// is silently dropped.
type ClassResult[R any] struct {
	IsResponse bool
	ID         string
	Response   R
	Event      *Event
}

// Config carries the protocol-specific pieces of a Client: error phrasing,
// the id scheme, and the classification hook.
type Config[R any] struct {
	Prefix         string // error-message prefix, e.g. "piadapter: "
	NotRunning     string // e.g. "sidecar not running" / "helper not running"
	MidCommandExit string // e.g. "sidecar exited mid-command" / "helper exited mid-command"
	Exited         string // failAllPending reason, e.g. "sidecar exited" / "helper exited"
	IDPrefix       string // correlation id prefix, e.g. "c" / "h"
	Classify       func(line []byte) ClassResult[R]
}

// pendingResult is delivered to a command waiter: exactly one of
// resp/err is meaningful. failAllPending uses err; normal routing uses resp.
type pendingResult[R any] struct {
	resp R
	err  error
}

// Client is a single JSONL RPC session over a stdin/stdout pair. Not safe
// to reuse after exit.
type Client[R any] struct {
	cfg Config[R]

	stdin  io.WriteCloser
	stdout io.Reader

	writeMu sync.Mutex

	pendingMu sync.Mutex
	pending   map[string]chan pendingResult[R]

	nextID atomic.Uint64

	events chan Event
	exited chan struct{}

	exitErrMu sync.Mutex // guards exitErr (written by readLoop and, for
	// process-backed clients, the cmd.Wait goroutine)
	exitErr error

	processDone chan struct{} // closed by cmd.Wait for process-backed clients
}

// NewWithPipes builds a Client over existing streams (tests, fakes).
// stdin may be nil if only reading events.
func NewWithPipes[R any](cfg Config[R], stdin io.WriteCloser, stdout io.Reader) *Client[R] {
	c := &Client[R]{
		cfg:     cfg,
		stdin:   stdin,
		stdout:  stdout,
		pending: make(map[string]chan pendingResult[R]),
		events:  make(chan Event, 256),
		exited:  make(chan struct{}),
	}
	go c.readLoop()
	return c
}

// Events returns the event stream. Closed when the peer exits.
func (c *Client[R]) Events() <-chan Event { return c.events }

// Exited is closed when the read loop ends (process exited or streams
// closed). ExitErr reports why, if known.
func (c *Client[R]) Exited() <-chan struct{} { return c.exited }

// ExitErr reports why the peer exited, if known.
func (c *Client[R]) ExitErr() error {
	c.exitErrMu.Lock()
	defer c.exitErrMu.Unlock()
	return c.exitErr
}

// setExitErr records why the peer exited. It is called from both the read
// loop and (for process-backed clients) the cmd.Wait goroutine, so the
// mutex keeps the two writers from racing.
func (c *Client[R]) setExitErr(err error) {
	c.exitErrMu.Lock()
	defer c.exitErrMu.Unlock()
	c.exitErr = err
}

// NewID generates the next auto-generated correlation id with the given
// prefix ("c" for piadapter, "h" for pilogin).
func (c *Client[R]) NewID(prefix string) string {
	return fmt.Sprintf("%s%d", prefix, c.nextID.Add(1))
}

// Command sends a command request with an auto-generated correlation id
// ("c1", "h1", … per Config.IDPrefix) and waits for its response. name is
// used only in error messages; fields are merged into the request object
// after "type" and "id" are set, so a field named "type" or "id" overrides
// them.
func (c *Client[R]) Command(ctx context.Context, name string, fields map[string]any) (R, error) {
	return c.CommandID(ctx, "", name, fields)
}

// CommandID is Command with a caller-chosen correlation id: the id appears
// in the request object and in the responses/events routed by id, so the
// caller can bridge it to its own identity (e.g. the frontend command id a
// login flow is keyed by). An empty id falls back to auto-generation via
// NewID(cfg.IDPrefix).
func (c *Client[R]) CommandID(ctx context.Context, id, name string, fields map[string]any) (R, error) {
	if id == "" {
		id = c.NewID(c.cfg.IDPrefix)
	}

	obj := map[string]any{"type": name, "id": id}
	for k, v := range fields {
		obj[k] = v
	}

	return c.Request(ctx, id, name, obj)
}

// Request registers id as a pending correlation, writes obj to stdin, and
// waits for the response classified against id. name is used only in error
// messages; ctx bounds the wait. fields must already be merged into obj.
func (c *Client[R]) Request(ctx context.Context, id, name string, obj map[string]any) (R, error) {
	var zero R
	ch := make(chan pendingResult[R], 1)
	c.pendingMu.Lock()
	if c.isClosedLocked() {
		c.pendingMu.Unlock()
		return zero, errors.New(c.cfg.Prefix + c.cfg.NotRunning)
	}
	c.pending[id] = ch
	c.pendingMu.Unlock()

	if err := c.writeJSON(obj); err != nil {
		c.dropPending(id)
		return zero, fmt.Errorf("%swrite %s: %w", c.cfg.Prefix, name, err)
	}

	select {
	case res := <-ch:
		return res.resp, res.err
	case <-ctx.Done():
		c.dropPending(id)
		return zero, ctx.Err()
	case <-c.exited:
		return zero, errors.New(c.cfg.Prefix + c.cfg.MidCommandExit)
	}
}

// Send writes a fire-and-forget message that expects no response.
func (c *Client[R]) Send(obj map[string]any) error {
	return c.writeJSON(obj)
}

// Close terminates the peer (if it owns a process) and closes stdin.
func (c *Client[R]) Close() error {
	if c.stdin != nil {
		_ = c.stdin.Close()
	}
	return nil
}

// WaitForExit waits for a process-backed peer to finish, or for a pipe-backed
// test client to close its output stream. It returns false when the timeout
// expires, allowing the caller to decide whether a forced kill is necessary.
//
// It waits on processDone (closed by cmd.Wait), not exited (closed by
// readLoop): per os/exec, Wait may close the stdout pipe before the read
// loop drains it, so "process exited" does not strictly mean "readers
// drained". For the graceful-stop use case the important flush is the
// peer's own state write, which completes before the process exits.
func (c *Client[R]) WaitForExit(timeout time.Duration) bool {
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

func (c *Client[R]) writeJSON(obj any) error {
	if c.stdin == nil {
		return errors.New(c.cfg.Prefix + "no stdin")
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

func (c *Client[R]) dropPending(id string) {
	c.pendingMu.Lock()
	delete(c.pending, id)
	c.pendingMu.Unlock()
}

func (c *Client[R]) isClosedLocked() bool {
	select {
	case <-c.exited:
		return true
	default:
		return false
	}
}

// readLoop decodes JSONL records. Framing: split on '\n' only; any trailing
// '\r' and/or '\n' bytes on each record are stripped by trimLine. Each
// record is handed to the protocol-specific classification hook.
func (c *Client[R]) readLoop() {
	defer close(c.events)
	defer close(c.exited)
	defer c.failAllPending(errors.New(c.cfg.Prefix + c.cfg.Exited))

	reader := bufio.NewReaderSize(c.stdout, 1<<20)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			line = trimLine(line)
			if len(line) > 0 {
				c.handle(line)
			}
		}
		if err != nil {
			if err != io.EOF {
				c.setExitErr(err)
			}
			return
		}
	}
}

// trimLine strips all trailing '\n' and '\r' bytes from b (not just a
// single one), so "x\r\n\n" becomes "x".
func trimLine(b []byte) []byte {
	for len(b) > 0 && (b[len(b)-1] == '\n' || b[len(b)-1] == '\r') {
		b = b[:len(b)-1]
	}
	return b
}

// handle routes one record via the classification hook.
func (c *Client[R]) handle(line []byte) {
	res := c.cfg.Classify(line)
	if res.IsResponse {
		c.pendingMu.Lock()
		ch, ok := c.pending[res.ID]
		if ok {
			delete(c.pending, res.ID)
		}
		c.pendingMu.Unlock()
		if ok {
			ch <- pendingResult[R]{resp: res.Response}
		}
		// Responses for ids we are not waiting on (e.g. aborted waits)
		// are dropped by design.
		return
	}
	if res.Event != nil {
		c.emit(*res.Event)
	}
}

func (c *Client[R]) emit(ev Event) {
	select {
	case c.events <- ev:
	default:
		// Never block the read loop; a full channel means the consumer is
		// wedged. Drop is preferable to deadlock; the consumer resyncs via
		// snapshot on sequence gaps anyway.
	}
}

func (c *Client[R]) failAllPending(err error) {
	c.pendingMu.Lock()
	defer c.pendingMu.Unlock()
	for id, ch := range c.pending {
		ch <- pendingResult[R]{err: err}
		delete(c.pending, id)
	}
}

// ---------------------------------------------------------------------------
// Process-backed client
// ---------------------------------------------------------------------------

// ProcessConfig describes how to launch the peer process.
type ProcessConfig struct {
	Binary string   // path to the peer binary
	Args   []string // full argument list (may be empty)
	Dir    string   // working directory ("" = inherit)
}

// StartProcess spawns the peer and returns a ready Client plus the
// underlying cmd for lifecycle management. prefix is the consumer's
// error-message prefix ("piadapter: " / "pilogin: "). newClient builds the
// typed client over the pipes (wiring the consumer's Config).
func StartProcess[R any](cfg ProcessConfig, extraEnv []string, prefix string, newClient func(io.WriteCloser, io.Reader) *Client[R]) (*Client[R], *exec.Cmd, error) {
	cmd := exec.Command(cfg.Binary, cfg.Args...)
	cmd.Dir = cfg.Dir
	cmd.Env = extraEnv

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, nil, fmt.Errorf("%sstdin pipe: %w", prefix, err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, nil, fmt.Errorf("%sstdout pipe: %w", prefix, err)
	}
	// Stderr is inherited: the peers write protocol JSON to stdout only.

	if err := cmd.Start(); err != nil {
		return nil, nil, fmt.Errorf("%sstart %s: %w", prefix, cfg.Binary, err)
	}

	c := newClient(stdin, stdout)
	c.processDone = make(chan struct{})
	go func() {
		err := cmd.Wait()
		if err != nil {
			c.setExitErr(err)
		}
		close(c.processDone)
		// readLoop closing exited is the authoritative signal for readers.
	}()
	return c, cmd, nil
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

// MergedEnv overlays extra KEY=VALUE entries onto base: entries in extra
// win over same-key entries in base (duplicates removed), unrelated entries
// in base are kept. Entries lacking a "=" separator (or with an empty key)
// are silently dropped from extra; entries in base are passed through
// unchanged. Extra entries are appended in map order, so their relative
// order is not preserved.
func MergedEnv(base, extra []string) []string {
	override := map[string]string{}
	for _, kv := range extra {
		if i := strings.IndexByte(kv, '='); i > 0 {
			override[kv[:i]] = kv
		}
	}
	out := make([]string, 0, len(base)+len(extra))
	for _, kv := range base {
		if i := strings.IndexByte(kv, '='); i > 0 {
			if _, replaced := override[kv[:i]]; replaced {
				continue
			}
		}
		out = append(out, kv)
	}
	for _, kv := range override {
		out = append(out, kv)
	}
	return out
}
