package core

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/jschool/coconut/internal/piadapter"
	"github.com/jschool/coconut/internal/protocol"
)

// rebuildMessagesLocked fetches pi's message history into domain state.
func (e *Engine) rebuildMessagesLocked(done func()) {
	e.sendPi("get_messages", nil, func(resp piadapter.Response, err error) {
		if err == nil && resp.Success {
			e.state.messages = parsePiMessages(resp.Data)
		}
		done()
	})
}

// rebuildToolCallsLocked reads the pi session transcript file and
// reconstructs tool call history (and the most recent show_content
// content doc) into domain state. Synchronous — it's a file read, not a
// pi RPC, so no callback is needed (unlike rebuildMessagesLocked).
// Actor-only.
func (e *Engine) rebuildToolCallsLocked(sessionFile string) {
	if sessionFile == "" {
		return
	}

	f, err := os.Open(sessionFile)
	if err != nil {
		// File doesn't exist (e.g. very first run) — nothing to restore.
		return
	}
	defer func() { _ = f.Close() }()

	type tcEntry struct {
		id             string
		tool           string
		label          string
		path           string
		what           string
		why            string
		steps          []string
		groupLabel     string
		command        string
		status         string
		messageOrdinal int
		output         string
	}

	calls := map[string]*tcEntry{}
	var order []string
	var lastShowContentArgs map[string]any

	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)

	assistantOrdinal := 0
	currentOrdinal := 0
	toolCallCounter := 0
	for scanner.Scan() {
		var line struct {
			Type       string         `json:"type"`
			ToolCallID string         `json:"toolCallId"`
			ToolName   string         `json:"toolName"`
			Args       map[string]any `json:"args"`
			IsError    bool           `json:"isError"`
			Result     struct {
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"result"`
			Title      string          `json:"title"`
			MessageRaw json.RawMessage `json:"message"`
		}
		if err := json.Unmarshal(scanner.Bytes(), &line); err != nil {
			continue
		}

		switch line.Type {
		case "tool_execution_start":
			info := extractToolArgs(line.ToolName, line.Args)
			entry, exists := calls[line.ToolCallID]
			if !exists {
				entry = &tcEntry{id: line.ToolCallID, status: protocol.ToolDone}
				calls[line.ToolCallID] = entry
				order = append(order, line.ToolCallID)
			}
			entry.tool = line.ToolName
			entry.label = toolLabel(line.ToolName, info)
			entry.path = info.Path
			entry.what = info.What
			entry.why = info.Why
			entry.steps = info.Steps
			entry.command = info.Command
			entry.groupLabel = info.GroupLabel
			if currentOrdinal > 0 {
				entry.messageOrdinal = currentOrdinal
			}

			// Track the most recent show_content args for content restoration.
			if line.ToolName == "show_content" && line.Args != nil {
				lastShowContentArgs = line.Args
			}

		case "tool_execution_end":
			entry, ok := calls[line.ToolCallID]
			if !ok {
				continue
			}
			if line.IsError {
				entry.status = protocol.ToolError
			} else {
				entry.status = protocol.ToolDone
				// Restore content for the last successful show_content call.
				if entry.tool == "show_content" && lastShowContentArgs != nil {
					e.restoreContentFromArgs(lastShowContentArgs)
				}
			}
			// Stamp the final output (authoritative text from the result).
			var parts []string
			for _, c := range line.Result.Content {
				if c.Text != "" {
					parts = append(parts, c.Text)
				}
			}
			if output := strings.Join(parts, ""); output != "" {
				entry.output = capToolOutput(output)
			}

		case "extension_ui_request":
			// Approval requests carry the final what/why for the tool call.
			// Update the matching entry to match live behavior (where
			// registerApprovalLocked overwrites call.What with approval.What).
			if !strings.HasPrefix(line.Title, "coconut://") {
				continue
			}
			var msgData struct {
				ToolCallID string   `json:"toolCallId"`
				What       string   `json:"what"`
				Why        string   `json:"why"`
				Steps      []string `json:"steps"`
			}
			if err := json.Unmarshal(line.MessageRaw, &msgData); err != nil {
				continue
			}
			if entry, ok := calls[msgData.ToolCallID]; ok {
				entry.what = msgData.What
				entry.why = msgData.Why
				entry.steps = msgData.Steps
			}

		case "message":
			// v3 transcript format — used by the real pi on disk. Tool
			// calls are embedded as toolCall content blocks within
			// assistant messages (not separate RPC events).
			var msg struct {
				Role       string `json:"role"`
				ToolCallID string `json:"toolCallId"`
				IsError    bool   `json:"isError"`
				Content    []struct {
					Type      string         `json:"type"`
					Name      string         `json:"name"`
					ID        string         `json:"id"`
					Arguments map[string]any `json:"arguments"`
					Text      string         `json:"text"`
				} `json:"content"`
			}
			if err := json.Unmarshal(line.MessageRaw, &msg); err != nil {
				continue
			}
			// v3 tool results live in role:"toolResult" messages carrying the
			// output text + isError; stamp the matching call from them.
			if msg.Role == "toolResult" {
				entry, ok := calls[msg.ToolCallID]
				if !ok {
					continue
				}
				var parts []string
				for _, block := range msg.Content {
					if block.Type == "text" && block.Text != "" {
						parts = append(parts, block.Text)
					}
				}
				if output := strings.Join(parts, ""); output != "" {
					entry.output = capToolOutput(output)
				}
				if msg.IsError {
					entry.status = protocol.ToolError
				} else {
					entry.status = protocol.ToolDone
				}
				continue
			}
			if msg.Role != "assistant" {
				continue
			}
			hasText := false
			for _, block := range msg.Content {
				if block.Type == "text" && block.Text != "" {
					hasText = true
					break
				}
			}
			if hasText {
				assistantOrdinal++
				currentOrdinal = assistantOrdinal
			} else {
				currentOrdinal = 0
			}
			for _, block := range msg.Content {
				if block.Type != "toolCall" || block.Name == "" {
					continue
				}
				info := extractToolArgs(block.Name, block.Arguments)
				id := block.ID
				if id == "" {
					// v3 messages may omit the toolCallId; synthesize one.
					toolCallCounter++
					id = fmt.Sprintf("transcript-%d", toolCallCounter)
				}
				entry, exists := calls[id]
				if !exists {
					entry = &tcEntry{id: id, status: protocol.ToolDone}
					calls[id] = entry
					order = append(order, id)
				}
				entry.tool = block.Name
				entry.label = toolLabel(block.Name, info)
				entry.path = info.Path
				entry.what = info.What
				entry.why = info.Why
				entry.steps = info.Steps
				entry.command = info.Command
				entry.groupLabel = info.GroupLabel
				entry.messageOrdinal = currentOrdinal
				if block.Name == "show_content" && block.Arguments != nil {
					e.restoreContentFromArgs(block.Arguments)
					lastShowContentArgs = block.Arguments
				}
			}
		}
	}

	restored := make([]restoredToolCall, 0, len(order))
	for _, id := range order {
		entry := calls[id]
		restored = append(restored, restoredToolCall{
			call: protocol.ToolCall{
				ID:         entry.id,
				Tool:       entry.tool,
				Label:      entry.label,
				Path:       entry.path,
				What:       entry.what,
				Why:        entry.why,
				Steps:      entry.steps,
				Command:    entry.command,
				Output:     entry.output,
				Status:     entry.status,
				GroupLabel: entry.groupLabel,
			},
			messageOrdinal: entry.messageOrdinal,
		})
	}
	e.state.restoredToolCalls = restored
}

// extractToolArgs builds a toolStartInfo from a tool execution's args
// map. It is the single shared args→toolStartInfo implementation, used
// by both the live event flow and the transcript rebuild.
func extractToolArgs(toolName string, args map[string]any) toolStartInfo {
	info := toolStartInfo{ToolName: toolName, Args: args}
	if v, ok := args["path"].(string); ok {
		info.Path = v
	}
	if v, ok := args["command"].(string); ok {
		info.Command = v
	}
	if v, ok := args["content"].(string); ok {
		info.Content = v
	}
	if v, ok := args["file"].(string); ok {
		info.File = v
	}
	if v, ok := args["format"].(string); ok {
		info.Format = v
	}
	if v, ok := args["what"].(string); ok {
		info.What = v
	}
	if raw, ok := args["steps"].([]any); ok {
		steps := make([]string, 0, len(raw))
		for _, item := range raw {
			if s, ok := item.(string); ok && s != "" {
				steps = append(steps, s)
			}
		}
		info.Steps = steps
	}
	if v, ok := args["why"].(string); ok {
		info.Why = v
	}
	if v, ok := args["groupLabel"].(string); ok {
		info.GroupLabel = v
	}
	return info
}

// restoreContentFromArgs restores the content panel from a show_content
// tool call's args. Mode A (path+content): uses the provided content.
// Mode B (file): re-reads the file from disk. Actor-only.
func (e *Engine) restoreContentFromArgs(args map[string]any) {
	if args == nil {
		return
	}
	format := "markdown"
	if f, ok := args["format"].(string); ok {
		format = contentFormat(f)
	}
	if file, ok := args["file"].(string); ok && file != "" {
		path := file
		if !filepath.IsAbs(path) {
			path = filepath.Join(e.state.workspacePath, file)
		}
		if data, err := os.ReadFile(path); err == nil {
			e.state.content = &protocol.ContentDoc{
				Path:      file,
				Content:   string(data),
				Format:    format,
				UpdatedAt: nowMs(),
			}
		}
		return
	}
	if path, ok := args["path"].(string); ok && path != "" {
		content, _ := args["content"].(string)
		e.state.content = &protocol.ContentDoc{
			Path:      path,
			Content:   content,
			Format:    format,
			UpdatedAt: nowMs(),
		}
	}
}

// ---------------------------------------------------------------------------
// pi message history → domain messages
// ---------------------------------------------------------------------------

// parsePiMessages converts pi's AgentMessage list to chat messages.
// Roles: user (string or block content) and assistant (text blocks
// joined); toolResult/bashExecution are skipped (the chat timeline is
// event-derived, not history-derived).
func parsePiMessages(data json.RawMessage) []protocol.ChatMessage {
	var wrapper struct {
		Messages []json.RawMessage `json:"messages"`
	}
	if err := json.Unmarshal(data, &wrapper); err != nil {
		return nil
	}
	var out []protocol.ChatMessage
	n := 0
	for _, raw := range wrapper.Messages {
		var head struct {
			Role string `json:"role"`
		}
		if err := json.Unmarshal(raw, &head); err != nil {
			continue
		}
		switch head.Role {
		case "user":
			var msg struct {
				Content json.RawMessage `json:"content"`
			}
			_ = json.Unmarshal(raw, &msg)
			text := userText(msg.Content)
			if text == "" {
				continue
			}
			n++
			out = append(out, protocol.ChatMessage{ID: "h" + itoa(n), Role: "user", Text: text})
		case "assistant":
			var msg struct {
				Content []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
			}
			_ = json.Unmarshal(raw, &msg)
			var parts []string
			for _, c := range msg.Content {
				if c.Type == "text" && c.Text != "" {
					parts = append(parts, c.Text)
				}
			}
			if len(parts) == 0 {
				continue
			}
			n++
			out = append(out, protocol.ChatMessage{ID: "h" + itoa(n), Role: "assistant", Text: strings.Join(parts, "\n\n")})
		}
	}
	return out
}

func userText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &blocks); err == nil {
		var parts []string
		for _, b := range blocks {
			if b.Type == "text" {
				parts = append(parts, b.Text)
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}
