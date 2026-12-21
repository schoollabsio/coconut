package core

import (
	"context"
	"encoding/json"
	"sort"
	"time"

	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Custom provider management (issue #105)
// ---------------------------------------------------------------------------
//
// Custom providers live under `providers:` in settings.yaml. The UI edits
// them as structured upserts against the live YAML (yaml-patch's
// upsertProvider/removeProvider) and persists via settings.save — these
// commands only READ the current entries and run model discovery. Discovery
// is an HTTP call, so it is intercepted off the actor goroutine in
// HandleCommand (like workspace.pick); list is cheap and stays on the actor.

// cmdCustomProviderList returns the custom providers defined under
// providers: (entries whose id is not a built-in pi provider), plus the
// metadata the add/edit form needs: pi's known API formats and the built-in
// ids a custom id must not shadow.
func (e *Engine) cmdCustomProviderList(cmd protocol.Command, respond chan []byte) {
	ids := make([]string, 0, len(e.state.settings.Providers))
	for id := range e.state.settings.Providers {
		if !isKnownProvider(id) {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)

	providers := make([]protocol.CustomProviderInfo, 0, len(ids))
	for _, id := range ids {
		p := e.state.settings.Providers[id]
		info := protocol.CustomProviderInfo{
			ID:         id,
			Name:       p.Name,
			BaseURL:    p.BaseURL,
			API:        p.API,
			APIKey:     p.APIKey,
			AuthHeader: p.AuthHeader,
			Extra:      p.Extra,
			Headers:    p.Headers,
			Models:     providerEntryModels(id, p.Models),
			RawModels:  p.Models,
		}
		providers = append(providers, info)
	}

	builtin := make([]string, 0, len(knownProviderEnv))
	for id := range knownProviderEnv {
		builtin = append(builtin, id)
	}
	sort.Strings(builtin)

	respond <- respondOK(cmd, protocol.CustomProviderListResult{
		Providers:  providers,
		APIs:       knownAPIList(),
		BuiltinIDs: builtin,
	})
}

// handleCustomProviderDiscoverOffActor runs discovery OFF the actor
// goroutine: the HTTP listing can take seconds and must not block the
// single-writer loop.
func (e *Engine) handleCustomProviderDiscoverOffActor(cmd protocol.Command) []byte {
	var p protocol.CustomProviderDiscoverPayload
	if err := json.Unmarshal(cmd.Payload, &p); err != nil {
		return respondErr(cmd, "bad_payload", "custom_provider.discover_models needs {baseUrl, api}")
	}
	ctx, cancel := context.WithTimeout(context.Background(), discoveryTimeout+5*time.Second)
	defer cancel()
	models, err := discoverModels(ctx, p, e.cfg.HTTPClient)
	if err != nil {
		return respondErr(cmd, "discover_failed", err.Error())
	}
	return respondOK(cmd, protocol.CustomProviderDiscoverResult{Models: models})
}

// customProviderStatuses renders the settings.yaml providers: entries (custom
// ids only) as auth.status provider rows, so pickers list them alongside
// signed-in built-ins. A custom entry is "configured" once it has a base URL
// and API format — credentials (if any) live in the entry itself, not in the
// credential store.
func customProviderStatuses(s Settings) []protocol.AuthProviderStatus {
	ids := make([]string, 0, len(s.Providers))
	for id := range s.Providers {
		if !isKnownProvider(id) {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	out := make([]protocol.AuthProviderStatus, 0, len(ids))
	for _, id := range ids {
		p := s.Providers[id]
		name := p.Name
		if name == "" {
			name = id
		}
		out = append(out, protocol.AuthProviderStatus{
			ID:         id,
			Name:       name,
			Configured: p.BaseURL != "" && p.API != "",
			Source:     "settings.yaml",
			Type:       "custom",
		})
	}
	return out
}

// mergeCustomProviders appends the settings.yaml custom-provider rows to
// the login helper's provider list, skipping ids the helper already
// reported. The helper's ModelRuntime runs over models.json — materialized
// from these very providers: entries — so it enumerates custom providers
// itself; appending blindly double-listed them (duplicate <option> keys in
// the provider pickers).
func mergeCustomProviders(providers []protocol.AuthProviderStatus, s Settings) []protocol.AuthProviderStatus {
	seen := make(map[string]bool, len(providers))
	for _, p := range providers {
		seen[p.ID] = true
	}
	for _, info := range customProviderStatuses(s) {
		if seen[info.ID] {
			continue
		}
		providers = append(providers, info)
	}
	return providers
}

// providerEntryModels translates a providers: models: array (raw YAML maps)
// into the AuthModel view for the settings UI.
func providerEntryModels(providerID string, entries []map[string]any) []protocol.AuthModel {
	out := make([]protocol.AuthModel, 0, len(entries))
	for _, m := range entries {
		id, _ := m["id"].(string)
		if id == "" {
			continue
		}
		model := protocol.AuthModel{ID: id, Provider: providerID}
		if name, ok := m["name"].(string); ok {
			model.Name = name
		} else {
			model.Name = id
		}
		if reasoning, ok := m["reasoning"].(bool); ok {
			model.Reasoning = reasoning
		}
		if cw, ok := m["contextWindow"].(int); ok {
			model.ContextWindow = cw
		}
		out = append(out, model)
	}
	return out
}
