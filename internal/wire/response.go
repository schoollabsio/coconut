package wire

import "encoding/json"

// SidecarResponse answers a command sent via the pi sidecar client:
// pi's own "type":"response" envelope, decoded.
type SidecarResponse struct {
	ID      string
	Command string
	Success bool
	Data    json.RawMessage
	Err     string
}

// LoginResponse answers a request sent via the coconut-login helper client.
// Unlike pi's RPC (where responses are a dedicated envelope type), helper
// responses carry their own result type, so Type is part of the payload and
// Raw carries the full record for the caller to unmarshal.
type LoginResponse struct {
	ID      string
	Type    string // done | cancelled | error | ack | status_result | models_result
	OK      bool
	Message string
	Raw     json.RawMessage
}
