package core

import (
	"strings"

	"github.com/jschool/coconut/internal/protocol"
)

// Shared pi wire-format shapes and helpers. The pi sidecar speaks a
// content-block wire format ({type, text} blocks inside message,
// tool-result, and transcript-line payloads); these are the single
// named declarations for those shapes and the single places their
// text fields are extracted, joined, and mapped to tool statuses.

// contentBlock is the pi content-block shape (a message/tool-result
// "content" entry), reused by every text-join site.
type contentBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

// toolExecutionResult is the pi tool-execution result payload
// ("tool_execution_end" lines and events), shared by both decoders.
type toolExecutionResult struct {
	Content []contentBlock `json:"content"`
}

// joinTextBlocks concatenates the text fields of the given blocks with
// the given separator. Blocks are filtered by the two guard flags,
// matching the per-site guards in the pi wire format:
//
//	requireType=false, requireText=false — no filter
//	requireType=false, requireText=true  — text non-empty only
//	requireType=true,  requireText=true  — type "text" + text non-empty
//	requireType=true,  requireText=false — type "text" only
func joinTextBlocks(blocks []contentBlock, sep string, requireType bool, requireText bool) string {
	var parts []string
	for _, b := range blocks {
		if requireType && b.Type != "text" {
			continue
		}
		if requireText && b.Text == "" {
			continue
		}
		parts = append(parts, b.Text)
	}
	return strings.Join(parts, sep)
}

// toolResultStatus maps a pi tool-execution result's isError flag to
// the domain tool-call status string.
func toolResultStatus(isError bool) string {
	if isError {
		return protocol.ToolError
	}
	return protocol.ToolDone
}
