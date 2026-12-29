// Package pilogin wraps the coconut-login helper process (a headless
// driver for pi's ModelRuntime auth flows, see pi-login/helper.ts) and
// its JSONL protocol. The generic JSONL client mechanics (pipes, framing,
// command/response correlation, process lifecycle) live in
// internal/jsonlclient, and the shape of the records this package produces
// (the response envelope and the event record) is owned by internal/wire;
// this package contributes only the helper-specific pieces: the
// response-type classification, the "h%d" id scheme, and the login-helper
// binary resolution. It deliberately knows nothing about coconut's domain;
// normalization lives in internal/core (auth.go).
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
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"github.com/jschool/coconut/internal/bundled"
	"github.com/jschool/coconut/internal/jsonlclient"
	"github.com/jschool/coconut/internal/wire"
)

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
// The alias keeps this package's Client name on the shared JSONL client
// configured for the helper's protocol, so the delegation surface
// (Command, CommandID, Send, Events, …) lives in internal/jsonlclient.
type Client = jsonlclient.Client[wire.LoginResponse]

func newSharedClient(stdin io.WriteCloser, stdout io.Reader) *Client {
	cfg := jsonlclient.Config[wire.LoginResponse]{
		Prefix:         "pilogin: ",
		NotRunning:     "helper not running",
		MidCommandExit: "helper exited mid-command",
		Exited:         "helper exited",
		IDPrefix:       "h",
		Classify:       classify,
	}
	return jsonlclient.NewWithPipes(cfg, stdin, stdout)
}

// NewWithPipes builds a Client over existing streams (tests, fakes).
func NewWithPipes(stdin io.WriteCloser, stdout io.Reader) *Client {
	return newSharedClient(stdin, stdout)
}

// classify is the helper-specific routing hook: unlike pi's response
// envelope, helper responses carry their own result type, so a record is
// a response iff its type is in responseTypes (resolved by id);
// everything else is an event. The helper's stdout is protocol-only, so
// undecodable garbage is dropped silently.
func classify(line []byte) jsonlclient.ClassResult[wire.LoginResponse] {
	var head struct {
		Type string `json:"type"`
		ID   string `json:"id"`
	}
	if err := json.Unmarshal(line, &head); err != nil {
		return jsonlclient.ClassResult[wire.LoginResponse]{} // helper stdout is protocol-only; ignore garbage
	}

	if !responseTypes[head.Type] {
		return jsonlclient.ClassResult[wire.LoginResponse]{Event: &jsonlclient.Event{Type: head.Type, Raw: json.RawMessage(append([]byte(nil), line...))}}
	}

	resp := wire.LoginResponse{ID: head.ID, Type: head.Type, Raw: json.RawMessage(append([]byte(nil), line...))}
	switch head.Type {
	case "done", "ack", "status_result", "models_result":
		resp.OK = true
	case "cancelled", "error":
		resp.Message = jsonGetMessage(line)
		resp.OK = false
	}

	return jsonlclient.ClassResult[wire.LoginResponse]{IsResponse: true, ID: resp.ID, Response: resp}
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
	c, cmd, err := jsonlclient.StartProcess[wire.LoginResponse](
		jsonlclient.ProcessConfig{Binary: binary},
		env, "pilogin: ", newSharedClient,
	)
	if err != nil {
		return nil, nil, err
	}
	// Client aliases the shared client, so no wrapping is needed.
	return c, cmd, nil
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
		if p := bundled.FindBundledAsset(selfPath, "coconut-login", []string{"build", "sidecar", "coconut-login"}); p != "" {
			return p
		}
	}
	return "coconut-login" // PATH fallback
}
