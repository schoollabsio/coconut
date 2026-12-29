// Package piadapter wraps the pi sidecar process and its JSONL RPC
// protocol (pi docs/rpc.md). The generic JSONL client mechanics (pipes,
// framing, command/response correlation, process lifecycle) live in
// internal/jsonlclient, and the shape of the records this package produces
// (the response envelope, the event record, the launch spec) is owned by
// internal/wire; this package contributes only the pi-specific pieces: the
// response envelope decoding, record classification, and the "c%d" id
// scheme. It deliberately knows nothing about coconut's domain; normalization
// lives in internal/core.
package piadapter

import (
	"encoding/json"
	"io"
	"os/exec"

	"github.com/jschool/coconut/internal/jsonlclient"
	"github.com/jschool/coconut/internal/wire"
)

// Client is a single pi sidecar session. Not safe to reuse after exit.
// The alias keeps this package's Client name on the shared JSONL client
// configured for pi's RPC protocol, so the delegation surface (Command,
// Send, Events, …) lives in internal/jsonlclient.
type Client = jsonlclient.Client[wire.SidecarResponse]

// wireResponse mirrors pi's response envelope on the wire.
type wireResponse struct {
	Type    string          `json:"type"`
	ID      string          `json:"id"`
	Command string          `json:"command"`
	Success bool            `json:"success"`
	Data    json.RawMessage `json:"data"`
	Error   string          `json:"error"`
}

func newSharedClient(stdin io.WriteCloser, stdout io.Reader) *Client {
	cfg := jsonlclient.Config[wire.SidecarResponse]{
		Prefix:         "piadapter: ",
		NotRunning:     "sidecar not running",
		MidCommandExit: "sidecar exited mid-command",
		Exited:         "sidecar exited",
		IDPrefix:       "c",
		Classify:       classify,
	}
	return jsonlclient.NewWithPipes(cfg, stdin, stdout)
}

// NewWithPipes builds a Client over existing streams (tests, fakes).
// stdin may be nil if only reading events.
func NewWithPipes(stdin io.WriteCloser, stdout io.Reader) *Client {
	return newSharedClient(stdin, stdout)
}

// classify is the pi-specific routing hook: a record is a command response
// iff it carries the "response" envelope type (resolved by id); anything
// else is an event. Malformed records surface as synthetic events so the
// core can log them without killing the stream.
func classify(line []byte) jsonlclient.ClassResult[wire.SidecarResponse] {
	// Cheap classification: responses always carry "type":"response".
	var head struct {
		Type string `json:"type"`
		ID   string `json:"id"`
	}
	if err := json.Unmarshal(line, &head); err != nil {
		// Not valid JSON: surface as a synthetic event so the core can
		// log it without killing the stream.
		return jsonlclient.ClassResult[wire.SidecarResponse]{Event: &jsonlclient.Event{Type: "malformed_line", Raw: json.RawMessage(strQuote(string(line)))}}
	}

	if head.Type == "response" {
		var wr wireResponse
		if err := json.Unmarshal(line, &wr); err != nil {
			return jsonlclient.ClassResult[wire.SidecarResponse]{Event: &jsonlclient.Event{Type: "malformed_response", Raw: json.RawMessage(strQuote(string(line)))}}
		}
		resp := wire.SidecarResponse{ID: wr.ID, Command: wr.Command, Success: wr.Success, Data: wr.Data, Err: wr.Error}
		return jsonlclient.ClassResult[wire.SidecarResponse]{IsResponse: true, ID: wr.ID, Response: resp}
	}

	return jsonlclient.ClassResult[wire.SidecarResponse]{Event: &jsonlclient.Event{Type: head.Type, Raw: json.RawMessage(append([]byte(nil), line...))}}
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
	c, cmd, err := jsonlclient.StartProcess[wire.SidecarResponse](
		jsonlclient.ProcessConfig{Binary: cfg.Binary, Args: cfg.Args, Dir: cfg.Dir},
		extraEnv, "piadapter: ", newSharedClient,
	)
	if err != nil {
		return nil, nil, err
	}
	// Client aliases the shared client, so no wrapping is needed.
	return c, cmd, nil
}
