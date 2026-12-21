// Package piadapter wraps the pi sidecar process and its JSONL RPC
// protocol (pi docs/rpc.md). The generic JSONL client mechanics (pipes,
// framing, command/response correlation, process lifecycle) live in
// internal/jsonlclient; this package contributes only the pi-specific
// pieces: the response envelope decoding, record classification, and the
// "c%d" id scheme. It deliberately knows nothing about coconut's domain;
// normalization lives in internal/core.
package piadapter

import (
	"context"
	"encoding/json"
	"io"
	"os/exec"
	"time"

	"github.com/jschool/coconut/internal/jsonlclient"
)

// Event is a single non-response JSONL record from pi (agent events,
// extension_ui_request dialogs, etc.). Raw carries the full record for
// the normalizer.
type Event = jsonlclient.Event

// Response answers a command sent via Command().
type Response struct {
	ID      string
	Command string
	Success bool
	Data    json.RawMessage
	Err     string
}

// Client is a single pi sidecar session. Not safe to reuse after exit.
type Client struct {
	client *jsonlclient.Client[Response]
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

func newClient(stdin io.WriteCloser, stdout io.Reader) *Client {
	return &Client{client: newSharedClient(stdin, stdout)}
}

func newSharedClient(stdin io.WriteCloser, stdout io.Reader) *jsonlclient.Client[Response] {
	cfg := jsonlclient.Config[Response]{
		Prefix:         "piadapter: ",
		NotRunning:     "sidecar not running",
		MidCommandExit: "sidecar exited mid-command",
		Exited:         "sidecar exited",
		Classify:       classify,
	}
	return jsonlclient.NewWithPipes(cfg, stdin, stdout)
}

// NewWithPipes builds a Client over existing streams (tests, fakes).
// stdin may be nil if only reading events.
func NewWithPipes(stdin io.WriteCloser, stdout io.Reader) *Client {
	return newClient(stdin, stdout)
}

// Events returns the raw event stream. Closed when the sidecar exits.
func (c *Client) Events() <-chan Event { return c.client.Events() }

// Exited is closed when the read loop ends (process exited or streams
// closed). ExitErr reports why, if known.
func (c *Client) Exited() <-chan struct{} { return c.client.Exited() }

// ExitErr reports why the sidecar exited, if known.
func (c *Client) ExitErr() error { return c.client.ExitErr() }

// Command sends a pi command and waits for its response. The ctx bounds
// the wait. fields are merged into the command object (e.g. "message"
// for "prompt").
func (c *Client) Command(ctx context.Context, name string, fields map[string]any) (Response, error) {
	id := c.client.NewID("c")

	obj := map[string]any{"type": name, "id": id}
	for k, v := range fields {
		obj[k] = v
	}

	return c.client.Request(ctx, id, name, obj)
}

// Send writes a fire-and-forget message that expects no response
// (e.g. extension_ui_response).
func (c *Client) Send(obj map[string]any) error {
	return c.client.Send(obj)
}

// Close terminates the sidecar (if it owns a process) and closes stdin.
func (c *Client) Close() error {
	return c.client.Close()
}

// WaitForExit waits for a process-backed sidecar to finish, or for a pipe-backed
// test client to close its output stream. It returns false when the timeout
// expires, allowing the caller to decide whether a forced kill is necessary.
func (c *Client) WaitForExit(timeout time.Duration) bool {
	return c.client.WaitForExit(timeout)
}

// classify is the pi-specific routing hook: a record is a command response
// iff it carries the "response" envelope type (resolved by id); anything
// else is an event. Malformed records surface as synthetic events so the
// core can log them without killing the stream.
func classify(line []byte) jsonlclient.ClassResult[Response] {
	// Cheap classification: responses always carry "type":"response".
	var head struct {
		Type string `json:"type"`
		ID   string `json:"id"`
	}
	if err := json.Unmarshal(line, &head); err != nil {
		// Not valid JSON: surface as a synthetic event so the core can
		// log it without killing the stream.
		return jsonlclient.ClassResult[Response]{Event: &jsonlclient.Event{Type: "malformed_line", Raw: json.RawMessage(strQuote(string(line)))}}
	}

	if head.Type == "response" {
		var wr wireResponse
		if err := json.Unmarshal(line, &wr); err != nil {
			return jsonlclient.ClassResult[Response]{Event: &jsonlclient.Event{Type: "malformed_response", Raw: json.RawMessage(strQuote(string(line)))}}
		}
		resp := Response{ID: wr.ID, Command: wr.Command, Success: wr.Success, Data: wr.Data, Err: wr.Error}
		return jsonlclient.ClassResult[Response]{IsResponse: true, ID: wr.ID, Response: resp}
	}

	return jsonlclient.ClassResult[Response]{Event: &jsonlclient.Event{Type: head.Type, Raw: json.RawMessage(append([]byte(nil), line...))}}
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
	c, cmd, err := jsonlclient.StartProcess[Response](
		jsonlclient.ProcessConfig{Binary: cfg.Binary, Args: cfg.Args, Dir: cfg.Dir},
		extraEnv, "piadapter: ", newSharedClient,
	)
	if err != nil {
		return nil, nil, err
	}
	return &Client{client: c}, cmd, nil
}
