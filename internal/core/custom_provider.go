package core

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Custom providers (issue #105) — settings.yaml providers: entries that are
// not pi's built-in provider ids. They are managed from the Provider panel:
// structured edits patch the live settings.yaml (frontend yaml-patch path)
// and persist through settings.save; their apiKey deliberately stays in the
// providers: entry (written to pi's models.json, 0600) instead of the
// credential store built-ins use.
// ---------------------------------------------------------------------------

// discoverableAPIs are the API formats with an OpenAI-style model-list
// endpoint (GET {baseUrl}/models). Everything else (anthropic-messages,
// mistral-conversations, …) is manual model entry only — see issue #105.
var discoverableAPIs = map[string]bool{
	"openai-completions": true,
	"openai-responses":   true,
}

func isDiscoverableAPI(api string) bool { return discoverableAPIs[api] }

func discoverableAPIList() []string {
	out := make([]string, 0, len(discoverableAPIs))
	for a := range discoverableAPIs {
		out = append(out, a)
	}
	sort.Strings(out)
	return out
}

func builtinProviderList() []string {
	out := make([]string, 0, len(knownProviderEnv))
	for id := range knownProviderEnv {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// isCustomProviderID reports whether id names a custom provider: defined
// under settings.yaml providers: and not one of pi's built-in ids (a
// built-in id under providers: is an endpoint override, not a custom
// provider — it keeps the built-in's auth semantics).
func isCustomProviderID(cfg Settings, id string) bool {
	if id == "" || isKnownProvider(id) {
		return false
	}
	_, ok := cfg.Providers[id]
	return ok
}

// customProviderModels translates a custom provider's models: entries into
// the auth.models shape, so the provider/model pickers list them without the
// login helper (which only knows built-in providers).
func customProviderModels(p ProviderSettings, id string) []protocol.AuthModel {
	out := make([]protocol.AuthModel, 0, len(p.Models))
	for _, m := range p.Models {
		mid, _ := m["id"].(string)
		if strings.TrimSpace(mid) == "" {
			continue
		}
		name, _ := m["name"].(string)
		if name == "" {
			name = mid
		}
		reasoning, _ := m["reasoning"].(bool)
		am := protocol.AuthModel{ID: mid, Name: name, Provider: id, Reasoning: reasoning}
		if cw, ok := numericInt(m["contextWindow"]); ok {
			am.ContextWindow = cw
		}
		out = append(out, am)
	}
	return out
}

// appendCustomProviders appends settings.yaml custom providers (non built-in
// ids under providers:) to an auth.status provider list. The login helper
// enumerates the same custom entries from models.json, so ids the helper
// already reported are skipped — auth.status must list each provider exactly
// once (the helper's richer entry wins when it is present). Custom providers
// are always "configured": the endpoint is defined in settings.yaml and the
// apiKey — when present — lives in its providers: entry, not the credential
// store.
func appendCustomProviders(providers []protocol.AuthProviderStatus, cfg Settings) []protocol.AuthProviderStatus {
	seen := make(map[string]bool, len(providers))
	for _, p := range providers {
		seen[p.ID] = true
	}
	ids := make([]string, 0, len(cfg.Providers))
	for id := range cfg.Providers {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if isKnownProvider(id) || seen[id] {
			continue
		}
		p := cfg.Providers[id]
		name := p.Name
		if name == "" {
			name = id
		}
		st := protocol.AuthProviderStatus{
			ID:         id,
			Name:       name,
			APIKey:     p.APIKey != "",
			Configured: true,
			Source:     "custom endpoint",
		}
		if st.APIKey {
			st.Type = "api_key"
		}
		providers = append(providers, st)
	}
	return providers
}

// numericInt reads the integer value a model field can carry after settings
// parsing: yaml.v3 decodes a bare integer (contextWindow: 200000) as int
// (uint64 for values past int range), JSON-shaped payloads as float64.
// Anything else is not an integer.
func numericInt(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case int64:
		return int(n), true
	case uint64:
		return int(n), true
	case float64:
		return int(n), true
	}
	return 0, false
}

// ---------------------------------------------------------------------------
// Model discovery — GET {baseUrl}/models with the bearer token
// ---------------------------------------------------------------------------

// discoverModels fetches the model ids an OpenAI-style endpoint serves.
// Only openai-completions / openai-responses are supported; every other API
// format errors (manual entry only). The response is accepted in both shapes
// seen in the wild: OpenAI's {"data":[{"id":…}]} and a bare array of
// objects/strings. Ids keep the server's order, deduplicated.
func discoverModels(ctx context.Context, baseURL, api, apiKey string, headers map[string]string) ([]string, error) {
	if !isDiscoverableAPI(api) {
		return nil, fmt.Errorf("model discovery is not supported for api %q — add models manually (Settings → Provider → Custom providers)", api)
	}
	u, err := modelsURL(baseURL)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, fmt.Errorf("model discovery: %w", err)
	}
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	req.Header.Set("Accept", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("model discovery: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, fmt.Errorf("model discovery: read response: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		snippet := strings.TrimSpace(string(body))
		if len(snippet) > 200 {
			snippet = snippet[:200] + "…"
		}
		suffix := ""
		if snippet != "" {
			suffix = " — " + snippet
		}
		return nil, fmt.Errorf("model discovery: %s returned HTTP %d%s", baseURL, resp.StatusCode, suffix)
	}
	return parseModelIDs(body)
}

// modelsURL joins {baseUrl}/models, tolerating a trailing slash on the base.
func modelsURL(baseURL string) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if trimmed == "" {
		return "", fmt.Errorf("model discovery: baseUrl is required")
	}
	u, err := url.Parse(trimmed)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("model discovery: %q is not a valid http(s) baseUrl", baseURL)
	}
	return trimmed + "/models", nil
}

// parseModelIDs accepts {"data":[{"id":…},…]}, {"models":[…]} and a bare
// array of objects or strings; ids come back in server order, deduplicated.
func parseModelIDs(body []byte) ([]string, error) {
	var items []json.RawMessage
	var openai struct {
		Data   []json.RawMessage `json:"data"`
		Models []json.RawMessage `json:"models"`
	}
	if err := json.Unmarshal(body, &openai); err == nil {
		if len(openai.Data) > 0 {
			items = openai.Data
		} else if len(openai.Models) > 0 {
			items = openai.Models
		}
	}
	if items == nil {
		if err := json.Unmarshal(body, &items); err != nil {
			return nil, fmt.Errorf("model discovery: response is not a model list (%v)", err)
		}
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(items))
	for _, raw := range items {
		var s string
		if err := json.Unmarshal(raw, &s); err == nil {
			addModelID(&out, seen, s)
			continue
		}
		var obj struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &obj); err == nil {
			addModelID(&out, seen, obj.ID)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("model discovery: endpoint returned no models")
	}
	return out, nil
}

func addModelID(out *[]string, seen map[string]bool, id string) {
	id = strings.TrimSpace(id)
	if id == "" || seen[id] {
		return
	}
	seen[id] = true
	*out = append(*out, id)
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

// cmdCustomProviderInfo reports the option sets for the custom-provider
// form: pi's known API formats, the ones that auto-discover, and the
// built-in provider ids custom ids must not collide with.
func (e *Engine) cmdCustomProviderInfo(cmd protocol.Command, respond chan []byte) {
	respond <- respondOK(cmd, protocol.CustomProviderInfoResult{
		APIs:             knownAPIList(),
		DiscoverableAPIs: discoverableAPIList(),
		BuiltinProviders: builtinProviderList(),
	})
}

// cmdCustomProviderDiscoverModels runs the endpoint probe off the actor
// goroutine (the HTTP call must not stall the single-writer loop) and
// responds on the buffered channel when it settles.
func (e *Engine) cmdCustomProviderDiscoverModels(cmd protocol.Command, respond chan []byte) {
	var p protocol.CustomProviderDiscoverPayload
	if err := json.Unmarshal(cmd.Payload, &p); err != nil || strings.TrimSpace(p.BaseURL) == "" {
		respond <- respondErr(cmd, "bad_payload", "custom_provider.discover_models needs {baseUrl, api}")
		return
	}
	baseURL, api := strings.TrimSpace(p.BaseURL), strings.TrimSpace(p.API)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		ids, err := discoverModels(ctx, baseURL, api, p.APIKey, p.Headers)
		if err != nil {
			respond <- respondErr(cmd, "discover_failed", err.Error())
			return
		}
		respond <- respondOK(cmd, protocol.CustomProviderDiscoverResult{Models: ids})
	}()
}