package core

import (
	"encoding/json"

	"github.com/jschool/coconut/internal/protocol"
	"github.com/jschool/coconut/internal/piadapter"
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
		func(resp piadapter.Response, err error) []byte {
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
// supports. Levels are fetched lazily (on popover open) so the common path
// never pays for a round-trip.
func (e *Engine) cmdAgentThinkingGet(cmd protocol.Command, respond chan []byte) {
	if !e.piUp || e.pi == nil {
		respond <- respondErr(cmd, "pi_not_running", "agent sidecar is not running")
		return
	}
	e.viaPi(cmd, respond, "get_available_thinking_levels", nil,
		func(resp piadapter.Response, err error) []byte {
			levels := parseAvailableLevels(resp)
			return respondOK(cmd, protocol.ThinkingGetResult{
				Level:  e.state.thinkingLevel,
				Levels: levels,
			})
		})
}

// parseAvailableLevels tolerates the two plausible response shapes (an object
// with a levels array or a bare string array); returns nil on failure.
func parseAvailableLevels(resp piadapter.Response) []string {
	if !resp.Success || len(resp.Data) == 0 {
		return nil
	}
	var wrapped struct {
		Levels []string `json:"levels"`
	}
	if err := json.Unmarshal(resp.Data, &wrapped); err == nil && len(wrapped.Levels) > 0 {
		return wrapped.Levels
	}
	var bare []string
	if err := json.Unmarshal(resp.Data, &bare); err == nil && len(bare) > 0 {
		return bare
	}
	return nil
}
