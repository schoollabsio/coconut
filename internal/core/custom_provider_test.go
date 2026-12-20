package core

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// discoverModels — the endpoint probe behind custom_provider.discover_models
// ---------------------------------------------------------------------------

func modelsServer(t *testing.T, status int, body string, gotPath *string, gotAuth *string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if gotPath != nil {
			*gotPath = r.URL.Path
		}
		if gotAuth != nil {
			*gotAuth = r.Header.Get("Authorization")
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestDiscoverModelsOpenAIStyle(t *testing.T) {
	var path, auth string
	srv := modelsServer(t, http.StatusOK,
		`{"object":"list","data":[{"id":"gpt-5"},{"id":"gpt-5-mini"},{"id":"gpt-5"}]}`, &path, &auth)

	ids, err := discoverModels(context.Background(), srv.URL+"/v1", "openai-completions", "sk-test", nil)
	if err != nil {
		t.Fatalf("discover: %v", err)
	}
	if strings.Join(ids, ",") != "gpt-5,gpt-5-mini" { // deduped, server order kept
		t.Fatalf("ids = %v", ids)
	}
	if path != "/v1/models" {
		t.Fatalf("path = %q, want /v1/models", path)
	}
	if auth != "Bearer sk-test" {
		t.Fatalf("authorization header = %q", auth)
	}
}

func TestDiscoverModelsTrailingSlashAndNoKey(t *testing.T) {
	var path, auth string
	srv := modelsServer(t, http.StatusOK, `{"data":[{"id":"m1"}]}`, &path, &auth)

	ids, err := discoverModels(context.Background(), srv.URL+"/", "openai-responses", "", nil)
	if err != nil {
		t.Fatalf("discover: %v", err)
	}
	if len(ids) != 1 || ids[0] != "m1" {
		t.Fatalf("ids = %v", ids)
	}
	if path != "/models" {
		t.Fatalf("path = %q, want /models", path)
	}
	if auth != "" {
		t.Fatalf("no key should mean no Authorization header, got %q", auth)
	}
}

func TestDiscoverModelsBareArrayAndStringShapes(t *testing.T) {
	srv := modelsServer(t, http.StatusOK, `["alpha", {"id": "beta"}]`, nil, nil)
	ids, err := discoverModels(context.Background(), srv.URL, "openai-completions", "", nil)
	if err != nil {
		t.Fatalf("discover: %v", err)
	}
	if strings.Join(ids, ",") != "alpha,beta" {
		t.Fatalf("ids = %v", ids)
	}
}

func TestDiscoverModelsUnsupportedAPI(t *testing.T) {
	_, err := discoverModels(context.Background(), "https://example.com/v1", "anthropic-messages", "", nil)
	if err == nil || !strings.Contains(err.Error(), "not supported") {
		t.Fatalf("expected unsupported-api error, got %v", err)
	}
}

func TestDiscoverModelsInvalidBaseURL(t *testing.T) {
	for _, base := range []string{"", "ftp://example.com", "notaurl", "https://"} {
		if _, err := discoverModels(context.Background(), base, "openai-completions", "", nil); err == nil {
			t.Fatalf("expected error for baseUrl %q", base)
		}
	}
}

func TestDiscoverModelsHTTPError(t *testing.T) {
	srv := modelsServer(t, http.StatusUnauthorized, `{"error":"bad key"}`, nil, nil)
	_, err := discoverModels(context.Background(), srv.URL, "openai-completions", "sk-bad", nil)
	if err == nil || !strings.Contains(err.Error(), "HTTP 401") {
		t.Fatalf("expected HTTP-status error, got %v", err)
	}
}

func TestDiscoverModelsEmptyList(t *testing.T) {
	srv := modelsServer(t, http.StatusOK, `{"data":[]}`, nil, nil)
	if _, err := discoverModels(context.Background(), srv.URL, "openai-completions", "", nil); err == nil {
		t.Fatal("expected an error for an empty model list")
	}
}

// ---------------------------------------------------------------------------
// Custom-provider classification + auth.status / auth.models integration
// ---------------------------------------------------------------------------

func TestIsCustomProviderID(t *testing.T) {
	cfg := Settings{Providers: map[string]ProviderSettings{
		"myproxy":  {BaseURL: "https://proxy.example.com/v1"},
		"anthropic": {BaseURL: "https://proxy.internal/anthropic"}, // built-in override, not custom
	}}
	if !isCustomProviderID(cfg, "myproxy") {
		t.Fatal("myproxy should be custom")
	}
	if isCustomProviderID(cfg, "anthropic") {
		t.Fatal("a built-in id under providers: is an override, not a custom provider")
	}
	if isCustomProviderID(cfg, "unknown") || isCustomProviderID(cfg, "") {
		t.Fatal("undefined/empty ids are not custom providers")
	}
}

func TestAppendCustomProviders(t *testing.T) {
	cfg := Settings{Providers: map[string]ProviderSettings{
		"anthropic": {BaseURL: "https://proxy.internal/anthropic"}, // override: excluded
		"myproxy":   {BaseURL: "https://proxy.example.com/v1", APIKey: "sk-x"},
		"named":     {Name: "My Named Endpoint", BaseURL: "https://named.example.com/v1"},
	}}
	out := appendCustomProviders(nil, cfg)
	if len(out) != 2 {
		t.Fatalf("expected 2 custom providers, got %+v", out)
	}
	byID := map[string]protocol.AuthProviderStatus{}
	for _, p := range out {
		byID[p.ID] = p
	}
	my := byID["myproxy"]
	if !my.Configured || my.Name != "myproxy" || my.Source != "custom endpoint" || !my.APIKey || my.Type != "api_key" {
		t.Fatalf("myproxy status wrong: %+v", my)
	}
	if named := byID["named"]; named.Name != "My Named Endpoint" || named.APIKey || named.Type != "" {
		t.Fatalf("named status wrong: %+v", named)
	}
	if _, ok := byID["anthropic"]; ok {
		t.Fatal("built-in override must not appear as a custom provider")
	}
}

func TestCustomProviderModels(t *testing.T) {
	p := ProviderSettings{Models: []map[string]any{
		{"id": "m1", "reasoning": true},
		{"id": "m2", "contextWindow": float64(128000)},
		{"id": "  "}, // blank ids are skipped
	}}
	models := customProviderModels(p, "myproxy")
	if len(models) != 2 {
		t.Fatalf("models = %+v", models)
	}
	if !models[0].Reasoning || models[0].Provider != "myproxy" || models[0].Name != "m1" {
		t.Fatalf("models[0] = %+v", models[0])
	}
	if models[1].ContextWindow != 128000 || models[1].Reasoning {
		t.Fatalf("models[1] = %+v", models[1])
	}
}

// TestCustomProviderModelsContextWindowThroughParseSettings is the
// regression test for the integer-contextWindow drop: yaml.v3 decodes the
// normal `contextWindow: 200000` as an int, not a float64, so the old
// float64-only type assertion left AuthModel.ContextWindow at zero.
func TestCustomProviderModelsContextWindowThroughParseSettings(t *testing.T) {
	text := `provider: myproxy
providers:
  myproxy:
    baseUrl: https://proxy.example.com/v1
    api: openai-completions
    models:
      - id: big
        contextWindow: 200000
      - id: jsonish
        contextWindow: 128000.0
`
	cfg, _ := parseSettingsYAML(text)
	models := customProviderModels(cfg.Providers["myproxy"], "myproxy")
	if len(models) != 2 {
		t.Fatalf("models = %+v", models)
	}
	if models[0].ContextWindow != 200000 {
		t.Fatalf("yaml int contextWindow dropped: models[0] = %+v", models[0])
	}
	if models[1].ContextWindow != 128000 {
		t.Fatalf("float contextWindow dropped: models[1] = %+v", models[1])
	}
}

// TestAppendCustomProvidersSkipsHelperListedIDs pins the auth.status dedup:
// the login helper already enumerates settings.yaml custom providers from
// models.json, so appendCustomProviders must not list the same id twice.
func TestAppendCustomProvidersSkipsHelperListedIDs(t *testing.T) {
	cfg := Settings{Providers: map[string]ProviderSettings{
		"myproxy": {BaseURL: "https://proxy.example.com/v1", APIKey: "sk-x"},
		"named":   {Name: "My Named Endpoint", BaseURL: "https://named.example.com/v1"},
	}}
	// The helper reported myproxy already (models.json enumeration).
	existing := []protocol.AuthProviderStatus{{ID: "myproxy", Name: "helper myproxy", Configured: true}}
	out := appendCustomProviders(existing, cfg)
	count := 0
	for _, p := range out {
		if p.ID == "myproxy" {
			count++
			if p.Name != "helper myproxy" {
				t.Fatalf("helper entry should win, got %+v", p)
			}
		}
	}
	if count != 1 {
		t.Fatalf("myproxy listed %d times, want 1: %+v", count, out)
	}
	if len(out) != 2 {
		t.Fatalf("expected helper entry + named, got %+v", out)
	}
}

// newCustomProviderEngine boots an Engine over a settings.yaml that defines a
// custom provider (no sidecar, no login helper involved).
func newCustomProviderEngine(t *testing.T) *Engine {
	t.Helper()
	dir := t.TempDir()
	yaml := `provider: myproxy
model: m1
providers:
  myproxy:
    baseUrl: https://proxy.example.com/v1
    api: openai-completions
    apiKey: sk-x
    models:
      - id: m1
        reasoning: true
      - id: m2
bashWhitelist: [ls]
`
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	e, err := NewEngine(EngineConfig{ConfigDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	go e.Run(ctx)
	t.Cleanup(func() {
		e.Shutdown()
		cancel()
	})
	return e
}

func TestCustomProviderInfoCommand(t *testing.T) {
	e := newCustomProviderEngine(t)
	resp := sendCommand(t, e, protocol.CmdCustomProviderInfo, map[string]any{})
	if !resp.OK || resp.Payload == nil {
		t.Fatalf("info failed: %+v", resp)
	}
	var info protocol.CustomProviderInfoResult
	b, _ := json.Marshal(resp.Payload)
	if err := json.Unmarshal(b, &info); err != nil {
		t.Fatal(err)
	}
	if !contains(info.APIs, "openai-completions") || !contains(info.APIs, "anthropic-messages") {
		t.Fatalf("apis = %v", info.APIs)
	}
	if strings.Join(info.DiscoverableAPIs, ",") != "openai-completions,openai-responses" {
		t.Fatalf("discoverableApis = %v", info.DiscoverableAPIs)
	}
	if !contains(info.BuiltinProviders, "anthropic") || contains(info.BuiltinProviders, "myproxy") {
		t.Fatalf("builtinProviders = %v", info.BuiltinProviders)
	}
}

func TestAuthModelsCustomProviderFromSettings(t *testing.T) {
	e := newCustomProviderEngine(t)
	// Explicit provider id.
	resp := sendCommand(t, e, protocol.CmdAuthModels, map[string]any{"provider": "myproxy"})
	if !resp.OK {
		t.Fatalf("auth.models failed: %+v", resp.Error)
	}
	var got struct {
		Models []protocol.AuthModel `json:"models"`
	}
	b, _ := json.Marshal(resp.Payload)
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 2 || got.Models[0].ID != "m1" || !got.Models[0].Reasoning {
		t.Fatalf("models = %+v", got.Models)
	}
	// Empty provider falls back to the active (custom) provider too.
	resp = sendCommand(t, e, protocol.CmdAuthModels, map[string]any{})
	if !resp.OK {
		t.Fatalf("auth.models (ambient) failed: %+v", resp.Error)
	}
}

func TestCustomProviderDiscoverCommandRejectsBadPayload(t *testing.T) {
	e := newCustomProviderEngine(t)
	resp := sendCommand(t, e, protocol.CmdCustomProviderDiscover, map[string]any{"api": "openai-completions"})
	if resp.OK {
		t.Fatal("expected bad_payload for a missing baseUrl")
	}
	if resp.Error == nil || resp.Error.Code != "bad_payload" {
		t.Fatalf("error = %+v", resp.Error)
	}
}

// writeFakeLoginHelper installs a script standing in for coconut-login: it
// answers the engine's first helper request with a status_result carrying
// the given providers list, then idles until the engine closes stdin. This
// drives the real helper path (process, JSONL protocol) that the
// no-helper engine tests cannot cover.
func writeFakeLoginHelper(t *testing.T, providersJSON string) {
	t.Helper()
	script := filepath.Join(t.TempDir(), "fake-login.sh")
	body := "#!/bin/sh\n" +
		"line=$(head -n 1)\n" +
		`id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')` + "\n" +
		`printf '{"type":"status_result","id":"%s","providers":`+providersJSON+`,"credentials":[]}\n' "$id"` + "\n" +
		"while read -r _; do :; done\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("COCONUT_LOGIN_HELPER", script)
}

// TestAuthStatusDeduplicatesCustomProviders is the regression test for the
// double-listing bug: the login helper enumerates settings.yaml custom
// providers from models.json, and cmdAuthStatus used to append the same
// settings entries on top — auth.status listed myproxy twice. The helper's
// entry must win; each id appears exactly once.
func TestAuthStatusDeduplicatesCustomProviders(t *testing.T) {
	providers := `[{"id":"myproxy","name":"helper myproxy","auth":{"apiKey":true},"status":{"configured":true,"source":"models.json","type":"api_key"}},{"id":"anthropic","auth":{"oauth":true},"status":{"configured":false}}]`
	writeFakeLoginHelper(t, providers)

	e := newCustomProviderEngine(t) // settings.yaml defines the myproxy custom provider
	resp := sendCommand(t, e, protocol.CmdAuthStatus, nil)
	if !resp.OK || resp.Payload == nil {
		t.Fatalf("auth.status failed: %+v", resp)
	}
	var body struct {
		Providers []protocol.AuthProviderStatus `json:"providers"`
	}
	b, _ := json.Marshal(resp.Payload)
	if err := json.Unmarshal(b, &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Providers) != 2 {
		t.Fatalf("providers = %+v, want exactly 2 entries", body.Providers)
	}
	count := 0
	for _, p := range body.Providers {
		if p.ID == "myproxy" {
			count++
			if p.Source != "models.json" {
				t.Fatalf("helper entry should win over the settings append, got %+v", p)
			}
		}
	}
	if count != 1 {
		t.Fatalf("myproxy listed %d times, want 1: %+v", count, body.Providers)
	}
}

func contains(xs []string, x string) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}