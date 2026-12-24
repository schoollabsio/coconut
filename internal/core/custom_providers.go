package core

import (
	"sort"

	"github.com/jschool/coconut/internal/piadapter"
	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Custom provider management (issue #105)
// ---------------------------------------------------------------------------
//
// Custom providers have a private settings.yaml representation, but the UI
// uses structured custom_provider.* commands. Tokens and protected headers
// live in custom-credentials.json and are injected only for sidecar/discovery.
// Discovery HTTP work runs off the actor after saved credentials are copied
// into the private request payload; list responses are redacted.

// cmdCustomProviderList returns non-built-in providers with secret-free
// credential presence, protected-header names, and model metadata.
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
		credential := e.state.customCredentials[id]
		headers := map[string]string{}
		for name, value := range p.Headers {
			if !sensitiveHeader(name) {
				headers[name] = value
			}
		}
		protected := make([]string, 0, len(credential.Headers))
		for name := range credential.Headers {
			protected = append(protected, name)
		}
		for name := range p.Headers {
			if sensitiveHeader(name) {
				protected = append(protected, name)
			}
		}
		sort.Strings(protected)
		info := protocol.CustomProviderInfo{
			ID:               id,
			Name:             p.Name,
			BaseURL:          p.BaseURL,
			API:              p.API,
			HasAPIKey:        p.APIKey != "" || credential.APIKey != "",
			ProtectedHeaders: protected,
			AuthHeader:       p.AuthHeader,
			Headers:          headers,
			Models:           providerEntryModels(id, p.Models),
		}
		providers = append(providers, info)
	}

	builtin := piadapter.KnownProviderIDs()

	respond <- respondOK(cmd, protocol.CustomProviderListResult{
		Providers:  providers,
		APIs:       knownAPIList(),
		BuiltinIDs: builtin,
	})
}

// customProviderStatuses renders private provider entries (custom ids only)
// as auth.status provider rows. A custom entry is configured once it has a
// base URL and API format; credentials may live in the backend credential store.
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
			// Pointer, so an explicit reasoning: false survives the wire
			// instead of being dropped by omitempty and defaulted back on.
			model.Reasoning = &reasoning
		}
		if cw, ok := m["contextWindow"].(int); ok {
			model.ContextWindow = cw
		}
		out = append(out, model)
	}
	return out
}
