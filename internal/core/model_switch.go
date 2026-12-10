package core

import (
	"encoding/json"
	"strings"

	"github.com/jschool/coconut/internal/protocol"
)

// validThinkingLevels mirrors pi's VALID_THINKING_LEVELS. A trailing
// ":level" suffix on the model string is only treated as a thinking-level
// override when it names one of these.
var validThinkingLevels = map[string]bool{
	"off": true, "minimal": true, "low": true, "medium": true,
	"high": true, "xhigh": true, "max": true,
}

func isValidThinkingLevel(level string) bool { return validThinkingLevels[level] }

// resolveModelSwitch parses a settings.model value into the (provider,
// modelId, thinkingSuffix) triple that pi's set_model command takes.
// ok is false when the value is unusable for an in-flight switch (empty,
// a glob pattern, or an unparsable provider/model split).
func resolveModelSwitch(model string, defaultProvider string) (provider string, modelId string, thinkingSuffix string, ok bool) {
	s := strings.TrimSpace(model)
	if s == "" {
		return "", "", "", false
	}
	// Glob patterns / patterns are launch-time conveniences (pi matches
	// them); set_model takes a literal id.
	if strings.ContainsAny(s, "*?[") {
		return "", "", "", false
	}

	if i := strings.LastIndex(s, ":"); i > 0 {
		if suffix := s[i+1:]; isValidThinkingLevel(suffix) {
			thinkingSuffix = suffix
			s = s[:i]
		}
	}

	provider = defaultProvider
	if i := strings.Index(s, "/"); i > 0 {
		provider = s[:i]
		s = s[i+1:]
	}
	if s == "" {
		return "", "", "", false
	}
	return provider, s, thinkingSuffix, true
}

// settingsEqualExceptModel compares two settings for everything except the
// model line — i.e. the cheap path (no sidecar restart) is only safe when
// only the model line changed. Everything else that the launch-spec reads
// (provider, key, whitelist, models.json inputs) must be identical.
func settingsEqualExceptModel(a, b Settings) bool {
	if a.Provider != b.Provider || a.APIKey != b.APIKey {
		return false
	}
	if !sliceStringsEqual(a.BashWhitelist, b.BashWhitelist) {
		return false
	}
	return providersEqual(a.Providers, b.Providers)
}

func sliceStringsEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func providersEqual(a, b map[string]ProviderSettings) bool {
	if len(a) != len(b) {
		return false
	}
	// JSON round-trip normalizes map key order; slice order inside models
	// is preserved and significant (it defines pi's model ordering).
	ja, err := json.Marshal(a)
	if err != nil {
		return false
	}
	jb, err := json.Marshal(b)
	if err != nil {
		return false
	}
	return string(ja) == string(jb)
}

// runInFlight reports whether an agent run is in flight. A save during a
// run cannot be safely handled by a cheap in-flight switch (the model
// would change mid-turn), so callers refuse the save and ask the user to
// wait for the run to finish.
func runInFlight(status string) bool {
	switch status {
	case protocol.StatusIdle, protocol.StatusError:
		return false
	}
	return true
}
