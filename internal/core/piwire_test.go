package core

import (
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

// piwire helper unit tests: pin the shared pi content-block join and the
// tool-result status mapping.

func TestJoinTextBlocksGuards(t *testing.T) {
	blocks := []contentBlock{
		{Type: "text", Text: "a"},
		{Type: "other", Text: "b"},
		{Type: "text", Text: ""}, // empty text is filtered when requireText
		{Type: "text", Text: "c"},
		{Type: "toolCall", Text: "d"},
	}

	cases := []struct {
		name        string
		requireType bool
		requireText bool
		sep         string
		want        string
	}{
		// no filter: every block's text, including empties and non-text types
		{"no filter, newline sep", false, false, "\n", "a\nb\n\nc\nd"},
		{"no filter, empty sep", false, false, "", "abcd"},
		{"no filter, double newline sep", false, false, "\n\n", "a\n\nb\n\n\n\nc\n\nd"},
		// text non-empty only: all blocks with non-empty text, any type
		{"text non-empty only, empty sep", false, true, "", "abcd"},
		{"text non-empty only, newline sep", false, true, "\n", "a\nb\nc\nd"},
		// type "text" + text non-empty
		{"type text + non-empty, double newline sep", true, true, "\n\n", "a\n\nc"},
		{"type text + non-empty, newline sep", true, true, "\n", "a\nc"},
		// type "text" only: text-typed blocks, including empty text
		{"type text only, newline sep", true, false, "\n", "a\n\nc"},
		{"type text only, empty sep", true, false, "", "ac"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := joinTextBlocks(blocks, tc.sep, tc.requireType, tc.requireText); got != tc.want {
				t.Errorf("joinTextBlocks(..., %q, %v, %v) = %q, want %q",
					tc.sep, tc.requireType, tc.requireText, got, tc.want)
			}
		})
	}
}

func TestJoinTextBlocksEmpty(t *testing.T) {
	if got := joinTextBlocks(nil, "\n\n", true, true); got != "" {
		t.Errorf("joinTextBlocks(nil, ...) = %q, want empty", got)
	}
	if got := joinTextBlocks([]contentBlock{}, "", false, false); got != "" {
		t.Errorf("joinTextBlocks(empty, ...) = %q, want empty", got)
	}
}

func TestToolResultStatus(t *testing.T) {
	if got := toolResultStatus(false); got != protocol.ToolDone {
		t.Errorf("toolResultStatus(false) = %q, want %q", got, protocol.ToolDone)
	}
	if got := toolResultStatus(true); got != protocol.ToolError {
		t.Errorf("toolResultStatus(true) = %q, want %q", got, protocol.ToolError)
	}
}
