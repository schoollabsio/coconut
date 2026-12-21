// Package pilogin wraps the coconut-login helper process (a headless
// driver for pi's ModelRuntime auth flows, see pi-login/helper.ts) and
// its JSONL protocol. The generic JSONL client mechanics (pipes, framing,
// command/response correlation, process lifecycle) live in
// internal/jsonlclient; this package contributes only the helper-specific
// pieces: the response-type classification, the "h%d" id scheme, and the
// login-helper binary resolution. It deliberately knows nothing about
// coconut's domain; normalization lives in internal/core (auth.go).
//
// Wire protocol (one JSON object per line):
//
//	requests  (stdin) : {"type":"login"|"set_api_key"|"logout"|"status"|
//	                    "models"|"prompt_response"|"cancel", "id":...}
//	responses (stdout): {"type":"done"|"cancelled"|"error"|"ack"|
//	                    "status_result"|"models_result", "id":...}
//	events    (stdout): {"type":"ready"|"notify"|"prompt", ...}
//
// Unlike pi's RPC (type:"response" envelope), helper responses carry
// their own result type, so routing is by TYPE name: the six response
// types above resolve a pending request by id; everything else is an
// event.
package pilogin

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"

	"github.com/jschool/coconut/internal/jsonlclient"
)

// Event is an asynchronous helper record (ready, notify, prompt).
type Event = jsonlclient.Event

// Response answers a request sent via Command(). Raw carries the full
// record for the caller to unmarshal; Message is populated for
// cancelled/error results.
type Response struct {
	ID      string
	Type    string // done | cancelled | error | ack | status_result | models_result
	OK      bool
	Message string
	Raw     json.RawMessage
}

// responseTypes are the record types that resolve a pending request.
var responseTypes = map[string]bool{
	"done":          true,
	"cancelled":     true,
	"error":         true,
	"ack":           true,
	"status_result": true,
	"models_result": true,
}

// Client is a single login-helper session. Not safe to reuse after exit.
type Client struct {
	client *jsonlclient.Client[Response]
}

func newClient(stdin io.WriteCloser, stdout io.Reader) *Client {
	return &Client{client: newSharedClient(stdin, stdout)}
}

func newSharedClient(stdin io.WriteCloser, stdout io.Reader) *jsonlclient.Client[Response] {
	cfg := jsonlclient.Config[Response]{
		Prefix:         "pilogin: ",
		NotRunning:     "helper not running",
		MidCommandExit: "helper exited mid-command",
		Exited:         "helper exited",
		Classify:       classify,
	}
	return jsonlclient.NewWithPipes(cfg, stdin, stdout)
}

// NewWithPipes builds a Client over existing streams (tests, fakes).
func NewWithPipes(stdin io.WriteCloser, stdout io.Reader) *Client {
	return newClient(stdin, stdout)
}

// Events returns the helper event stream. Closed when the helper exits.
func (c *Client) Events() <-chan Event { return c.client.Events() }

// Exited is closed when the read loop ends. ExitErr reports why, if known.
func (c *Client) Exited() <-chan struct{} { return c.client.Exited() }

// ExitErr reports why the helper exited, if known.
func (c *Client) ExitErr() error { return c.client.ExitErr() }

// Command sends a helper request with an auto-generated id and waits for
// its response. The ctx bounds the wait. fields are merged into the
// request object.
func (c *Client) Command(ctx context.Context, name string, fields map[string]any) (Response, error) {
	return c.CommandID(ctx, "", name, fields)
}

// CommandID is Command with a caller-chosen correlation id. The id appears
// in the helper's response AND in the events it emits while the request
// runs (notify/prompt carry it), so the caller can bridge it to its own
// identity (e.g. the frontend command id a login flow is keyed by).
// An empty id falls back to auto-generation.
func (c *Client) CommandID(ctx context.Context, id, name string, fields map[string]any) (Response, error) {
	if id == "" {
		id = c.client.NewID("h")
	}

	obj := map[string]any{"type": name, "id": id}
	for k, v := range fields {
		obj[k] = v
	}

	return c.client.Request(ctx, id, name, obj)
}

// Send writes a fire-and-forget request that expects no response
// (prompt_response, cancel).
func (c *Client) Send(obj map[string]any) error {
	return c.client.Send(obj)
}

// Close closes stdin (the helper exits on stdin EOF).
func (c *Client) Close() error {
	return c.client.Close()
}

// classify is the helper-specific routing hook: unlike pi's response
// envelope, helper responses carry their own result type, so a record is
// a response iff its type is in responseTypes (resolved by id);
// everything else is an event. The helper's stdout is protocol-only, so
// undecodable garbage is dropped silently.
func classify(line []byte) jsonlclient.ClassResult[Response] {
	var head struct {
		Type string `json:"type"`
		ID   string `json:"id"`
	}
	if err := json.Unmarshal(line, &head); err != nil {
		return jsonlclient.ClassResult[Response]{} // helper stdout is protocol-only; ignore garbage
	}

	if !responseTypes[head.Type] {
		return jsonlclient.ClassResult[Response]{Event: &jsonlclient.Event{Type: head.Type, Raw: json.RawMessage(append([]byte(nil), line...))}}
	}

	resp := Response{ID: head.ID, Type: head.Type, Raw: json.RawMessage(append([]byte(nil), line...))}
	switch head.Type {
	case "done", "ack", "status_result", "models_result":
		resp.OK = true
	case "cancelled", "error":
		resp.Message = jsonGetMessage(line)
		resp.OK = false
	}

	return jsonlclient.ClassResult[Response]{IsResponse: true, ID: resp.ID, Response: resp}
}

// jsonGetMessage pulls the "message" field out of a record.
func jsonGetMessage(line []byte) string {
	var m struct {
		Message string `json:"message"`
	}
	_ = json.Unmarshal(line, &m)
	return m.Message
}

// ---------------------------------------------------------------------------
// Process launch + binary resolution
// ---------------------------------------------------------------------------

// StartProcess spawns the helper with the given environment and returns
// the client plus the underlying cmd for lifecycle management.
func StartProcess(binary string, env []string) (*Client, *exec.Cmd, error) {
	c, cmd, err := jsonlclient.StartProcess[Response](
		jsonlclient.ProcessConfig{Binary: binary},
		env, "pilogin: ", newSharedClient,
	)
	if err != nil {
		return nil, nil, err
	}
	return &Client{client: c}, cmd, nil
}

// MergedEnv returns os.Environ() overlaid with extra KEY=VALUE entries
// (duplicates removed, extra wins).
func MergedEnv(extra []string) []string {
	return jsonlclient.MergedEnv(os.Environ(), extra)
}

// ResolveLoginHelper locates the coconut-login binary: the COCONUT_LOGIN_HELPER
// override, next to the app binary (packaged), or under build/sidecar/ (dev).
func ResolveLoginHelper(selfPath string) string {
	if p := os.Getenv("COCONUT_LOGIN_HELPER"); p != "" {
		return p
	}
	if selfPath != "" {
		dir := filepath.Dir(selfPath)
		if p := filepath.Join(dir, "coconut-login"); isRegular(p) {
			return p
		}
		for i := 0; i < 6; i++ {
			if p := filepath.Join(dir, "build", "sidecar", "coconut-login"); isRegular(p) {
				if abs, err := filepath.Abs(p); err == nil {
					return abs
				}
				return p
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	return "coconut-login" // PATH fallback
}

func isRegular(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.Mode().IsRegular()
}
