package core

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/jschool/coconut/internal/protocol"
	"gopkg.in/yaml.v3"
)

// parseSettingsYAML decodes strictly: unknown top-level keys are rejected;
// unknown provider-entry keys land in Extra (passed through to pi).
func parseSettingsYAML(text string) (Settings, []protocol.ConfigProblem) {
	var s Settings
	dec := yaml.NewDecoder(bytes.NewReader([]byte(text)))
	dec.KnownFields(true)
	if err := dec.Decode(&s); err != nil {
		msg := strings.TrimPrefix(err.Error(), "yaml: ")
		return Settings{}, []protocol.ConfigProblem{{Severity: "error", Message: "invalid config: " + msg}}
	}
	return s, s.Validate(os.LookupEnv)
}

// HasErrors reports whether any problem blocks saving.
func HasErrors(ps []protocol.ConfigProblem) bool {
	for _, p := range ps {
		if p.Severity == "error" {
			return true
		}
	}
	return false
}

// DefaultSettingsYAML is written to settings.yaml on first run; its
// comments double as the config documentation shown in the settings modal.
var DefaultSettingsYAML = `# coconut settings

# Provider: a built-in pi provider (anthropic, openai, google, groq, mistral,
# xai, openrouter, deepseek, github-copilot, ...) or a name you define under
# "providers:" below.
provider: anthropic

# Model pattern (optional): bare id, provider/model, or provider/model:thinking.
# model: claude-sonnet-4-5

# DEPRECATED for built-in providers: sign in via Settings → Provider instead
# (credentials are stored in pi's credential store, auth.json — not here).
# Built-in providers can also read their usual env var (e.g.
# ANTHROPIC_API_KEY), which the sidecar inherits from your shell.
# Custom providers defined under providers: keep using their apiKey: entry.
apiKey: ""

# Custom endpoints and headers. Entries are written to pi's models.json;
# they can define new providers or override a built-in's endpoint.
# providers:
#   openrouter:
#     baseUrl: https://openrouter.ai/api/v1
#     api: openai-completions        # protocol the endpoint speaks
#     apiKey: sk-or-...              # literal key (stored in models.json)
#     authHeader: true               # send "Authorization: Bearer <apiKey>"
#     headers:
#       HTTP-Referer: https://example.com
#     models:
#       - id: anthropic/claude-sonnet-4
#       - id: openai/gpt-5
#         contextWindow: 200000
#
#   # Override a built-in's endpoint (e.g. a corporate proxy):
#   anthropic:
#     baseUrl: https://proxy.internal/anthropic
#     headers:
#       X-Tenant: blue

# Bash command prefixes the agent may run without approval.
bashWhitelist:
  - ls
  - cat
  - git status
  - git diff
  - git log
  - grep
  - find
  - head
  - tail
  - wc
`

func settingsPath(configDir string) string { return filepath.Join(configDir, "settings.yaml") }

// loadSettingsYAML loads settings.yaml, creating it from the template when
// missing. Returns the parsed config and the raw text (the settings modal
// edits raw text so user comments survive). An invalid on-disk config falls
// back to template defaults in memory while preserving the raw text.
func loadSettingsYAML(configDir string) (Settings, string) {
	data, err := os.ReadFile(settingsPath(configDir))
	if errors.Is(err, os.ErrNotExist) {
		data = []byte(DefaultSettingsYAML)
		_ = os.WriteFile(settingsPath(configDir), data, 0o600)
	}
	cfg, problems := parseSettingsYAML(string(data))
	if HasErrors(problems) {
		cfg, _ = parseSettingsYAML(DefaultSettingsYAML)
	}
	if cfg.BashWhitelist == nil {
		cfg.EnsureBashWhitelist(DefaultBashWhitelist...)
	}
	return cfg, string(data)
}

// saveSettingsYAML validates and, only when error-free, persists raw
// (0600). Problems are returned either way.
func saveSettingsYAML(configDir, raw string) (Settings, []protocol.ConfigProblem, error) {
	cfg, problems := parseSettingsYAML(raw)
	if HasErrors(problems) {
		return Settings{}, problems, nil
	}
	if cfg.BashWhitelist == nil {
		cfg.EnsureBashWhitelist(DefaultBashWhitelist...)
	}
	if err := os.WriteFile(settingsPath(configDir), []byte(raw), 0o600); err != nil {
		return Settings{}, problems, fmt.Errorf("settings: write: %w", err)
	}
	return cfg, problems, nil
}
