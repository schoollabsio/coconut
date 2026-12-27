package core

import (
	"encoding/json"
	"fmt"

	"github.com/jschool/coconut/internal/protocol"
	"github.com/jschool/coconut/internal/wire"
)

// ---------------------------------------------------------------------------
// Runtime thinking-level control (pi's set_thinking_level /
// get_available_thinking_levels). The live level is applied in-memory only —
// settings.yaml stays the launch-time seed, and the frontend updates on the
// thinking_level_changed wire event (normalize.go), so no sidecar restart.
// ---------------------------------------------------------------------------

// cmdAgentThinkingSet sets the live thinking level on the running session.
func (e *Engine) cmdAgentThinkingSet(cmd protocol.Command, respond chan []byte) {
	var p protocol.ThinkingSetPayload
	if err := json.Unmarshal(cmd.Payload, &p); err != nil || p.Level == "" {
		respond <- respondErr(cmd, "bad_payload", "agent.thinking.set needs {level}")
		return
	}
	if !e.piUp || e.pi == nil {
		respond <- respondErr(cmd, "pi_not_running", "agent sidecar is not running")
		return
	}
	e.viaPi(cmd, respond, "set_thinking_level", map[string]any{"level": p.Level},
		func(resp wire.SidecarResponse, err error) []byte {
			if err != nil || !resp.Success {
				return respondErr(cmd, "pi_internal_error", errString(err, resp.Err))
			}
			// The wire event (thinking_level_changed) carries the authoritative
			// level — including any clamping pi applied — so the response just
			// acknowledges the request.
			return respondOK(cmd, protocol.ThinkingSetPayload{Level: p.Level})
		})
}

// cmdAgentThinkingGet reports the live level and the levels the current model
// supports. The frontend fetches them while the control is mounted; RPC and
// response-shape failures stay explicit so they can be retried.
func (e *Engine) cmdAgentThinkingGet(cmd protocol.Command, respond chan []byte) {
	if !e.piUp || e.pi == nil {
		respond <- respondErr(cmd, "pi_not_running", "agent sidecar is not running")
		return
	}
	e.viaPi(cmd, respond, "get_available_thinking_levels", nil,
		func(resp wire.SidecarResponse, err error) []byte {
			return thinkingGetResponse(cmd, resp, err, e.state.thinkingLevel)
		})
}

// thinkingGetResponse keeps transport/RPC failures and malformed payloads out
// of the successful result path. In particular, an empty result is only OK when
// pi returned a valid empty levels array.
func thinkingGetResponse(cmd protocol.Command, resp wire.SidecarResponse, err error, level string) []byte {
	if err != nil || !resp.Success {
		message := errString(err, resp.Err)
		if message == "" {
			message = "thinking levels request failed"
		}
		return respondErr(cmd, "pi_internal_error", message)
	}
	levels, parseErr := parseAvailableLevels(resp)
	if parseErr != nil {
		return respondErr(cmd, "pi_internal_error", parseErr.Error())
	}
	return respondOK(cmd, protocol.ThinkingGetResult{
		Level:  level,
		Levels: levels,
	})
}

// parseAvailableLevels accepts both pi response shapes: an object containing a
// levels array, or a bare string array. It rejects missing, null, and malformed
// values instead of confusing them with a valid empty list.
func parseAvailableLevels(resp wire.SidecarResponse) ([]string, error) {
	if !resp.Success || len(resp.Data) == 0 {
		return nil, fmt.Errorf("invalid thinking levels response")
	}
	var wrapped struct {
		Levels json.RawMessage `json:"levels"`
	}
	if err := json.Unmarshal(resp.Data, &wrapped); err == nil && wrapped.Levels != nil {
		return decodeThinkingLevels(wrapped.Levels)
	}
	return decodeThinkingLevels(resp.Data)
}

func decodeThinkingLevels(data json.RawMessage) ([]string, error) {
	if len(data) == 0 || string(data) == "null" {
		return nil, fmt.Errorf("invalid thinking levels response")
	}
	var levels []string
	if err := json.Unmarshal(data, &levels); err != nil {
		return nil, fmt.Errorf("invalid thinking levels response: %w", err)
	}
	if levels == nil {
		levels = make([]string, 0)
	}
	return levels, nil
}
