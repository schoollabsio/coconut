package core

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
	"github.com/jschool/coconut/internal/wire"
)

type thinkingResponseEnvelope struct {
	OK      bool                `json:"ok"`
	Error   *protocol.ErrorInfo `json:"error"`
	Payload json.RawMessage     `json:"payload"`
}

func decodeThinkingResponse(t *testing.T, raw []byte) thinkingResponseEnvelope {
	t.Helper()
	var got thinkingResponseEnvelope
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("decode command response: %v (%s)", err, raw)
	}
	return got
}

func TestThinkingGetResponseRejectsFailures(t *testing.T) {
	tests := []struct {
		name string
		resp wire.SidecarResponse
		err  error
	}{
		{name: "rpc failure", resp: wire.SidecarResponse{Success: false, Err: "model unavailable"}},
		{name: "transport failure", resp: wire.SidecarResponse{Success: true}, err: errors.New("sidecar exited")},
		{name: "empty data", resp: wire.SidecarResponse{Success: true}},
		{name: "null levels", resp: wire.SidecarResponse{Success: true, Data: json.RawMessage(`{"levels":null}`)}},
		{name: "wrong level type", resp: wire.SidecarResponse{Success: true, Data: json.RawMessage(`{"levels":"off"}`)}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := decodeThinkingResponse(t, thinkingGetResponse(protocol.Command{ID: "test"}, tt.resp, tt.err, "off"))
			if got.OK {
				t.Fatal("failed or malformed response was reported as OK")
			}
			if got.Error == nil || got.Error.Code != "pi_internal_error" {
				t.Fatalf("error = %+v, want pi_internal_error", got.Error)
			}
			if got.Error.Message == "" {
				t.Fatal("error message is empty")
			}
		})
	}
}

func TestThinkingGetResponseValidLevelArrays(t *testing.T) {
	tests := []struct {
		name string
		data string
		want int
	}{
		{name: "wrapped empty", data: `{"levels":[]}`, want: 0},
		{name: "bare empty", data: `[]`, want: 0},
		{name: "wrapped levels", data: `{"levels":["off","high"]}`, want: 2},
		{name: "bare levels", data: `["off","high"]`, want: 2},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := decodeThinkingResponse(t, thinkingGetResponse(
				protocol.Command{ID: "test"},
				wire.SidecarResponse{Success: true, Data: json.RawMessage(tt.data)},
				nil,
				"off",
			))
			if !got.OK || got.Error != nil {
				t.Fatalf("valid response was rejected: %+v", got.Error)
			}
			var payload protocol.ThinkingGetResult
			if err := json.Unmarshal(got.Payload, &payload); err != nil {
				t.Fatalf("decode payload: %v", err)
			}
			if payload.Level != "off" {
				t.Errorf("level = %q, want off", payload.Level)
			}
			if payload.Levels == nil || len(payload.Levels) != tt.want {
				t.Errorf("levels = %#v, want non-nil length %d", payload.Levels, tt.want)
			}
		})
	}
}
