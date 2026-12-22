package core

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// discoverModels
// ---------------------------------------------------------------------------

func TestDiscoverModelsOpenAIWrapped(t *testing.T) {
	var gotAuth, gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"zephyr"},{"id":"alpha"},{"id":"alpha"},{"id":""}]}`))
	}))
	defer srv.Close()

	models, err := discoverModels(context.Background(), protocol.CustomProviderDiscoverPayload{
		BaseURL: srv.URL + "/v1",
		API:     "openai-completions",
		APIKey:  "sk-test",
	}, discoveryClient(nil))
	if err != nil {
		t.Fatal(err)
	}
	if gotAuth != "Bearer sk-test" {
		t.Errorf("auth header = %q", gotAuth)
	}
	if gotPath != "/v1/models" {
		t.Errorf("path = %q", gotPath)
	}
	// Deduped + sorted, reasoning off.
	if len(models) != 2 || models[0].ID != "alpha" || models[1].ID != "zephyr" {
		t.Fatalf("models = %+v", models)
	}
	for _, m := range models {
		if m.Reasoning {
			t.Errorf("discovered model %q must have reasoning:false", m.ID)
		}
	}
}

func TestDiscoverModelsBareArray(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`[{"id":"llama-3"},{"id":"mixtral"}]`))
	}))
	defer srv.Close()

	models, err := discoverModels(context.Background(), protocol.CustomProviderDiscoverPayload{
		BaseURL: srv.URL, // no key, no /v1 suffix
		API:     "openai-responses",
	}, discoveryClient(nil))
	if err != nil {
		t.Fatal(err)
	}
	if len(models) != 2 || models[0].ID != "llama-3" || models[1].ID != "mixtral" {
		t.Fatalf("models = %+v", models)
	}
}

func TestDiscoverModelsRejectsUnsupportedAPI(t *testing.T) {
	called := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { called = true }))
	defer srv.Close()

	_, err := discoverModels(context.Background(), protocol.CustomProviderDiscoverPayload{
		BaseURL: srv.URL,
		API:     "anthropic-messages",
	}, discoveryClient(nil))
	if err == nil {
		t.Fatal("expected error for anthropic-messages")
	}
	if called {
		t.Fatal("must not call the endpoint for unsupported APIs")
	}
}

func TestDiscoverModelsHTTPErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "nope", http.StatusUnauthorized)
	}))
	defer srv.Close()

	if _, err := discoverModels(context.Background(), protocol.CustomProviderDiscoverPayload{
		BaseURL: srv.URL, API: "openai-completions",
	}, discoveryClient(nil)); err == nil {
		t.Fatal("expected error on 401")
	}
}

func TestDiscoverModelsBadBaseURL(t *testing.T) {
	_, err := discoverModels(context.Background(), protocol.CustomProviderDiscoverPayload{
		BaseURL: "notaurl", API: "openai-completions",
	}, discoveryClient(nil))
	if err == nil {
		t.Fatal("expected error for invalid base URL")
	}
}

func TestDiscoverModelsAuthHeaderFlag(t *testing.T) {
	// authHeader:false must suppress the Authorization header even when an
	// API key is present (mirrors the sidecar honoring the flag in
	// models.json); an explicit true (or unset = default) still sends it.
	for _, tc := range []struct {
		name string
		flag *bool
		want string
	}{
		{"unset sends bearer", nil, "Bearer sk-test"},
		{"explicit true sends bearer", boolPtr(true), "Bearer sk-test"},
		{"false suppresses bearer", boolPtr(false), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var gotAuth string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				gotAuth = r.Header.Get("Authorization")
				_, _ = w.Write([]byte(`[]`))
			}))
			defer srv.Close()
			if _, err := discoverModels(context.Background(), protocol.CustomProviderDiscoverPayload{
				BaseURL: srv.URL, API: "openai-completions", APIKey: "sk-test", AuthHeader: tc.flag,
			}, discoveryClient(nil)); err == nil {
				t.Fatal("empty listing should error, keeping the request observable")
			}
			if gotAuth != tc.want {
				t.Errorf("Authorization = %q, want %q", gotAuth, tc.want)
			}
		})
	}
}

// ---------------------------------------------------------------------------
// injectable HTTP seam (issue #194): stub transport, no live httptest server
// ---------------------------------------------------------------------------

// stubTransport is an in-memory http.RoundTripper: discovery runs against
// it directly, with no listening server involved.
type stubTransport struct {
	status  int
	body    string
	err     error
	got     *http.Request
	calls   int
}

func (s *stubTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	s.calls++
	s.got = r
	if s.err != nil {
		return nil, s.err
	}
	return &http.Response{
		StatusCode: s.status,
		Status:     http.StatusText(s.status),
		Header:     make(http.Header),
		Body:       io.NopCloser(strings.NewReader(s.body)),
	}, nil
}

func TestDiscoverModelsInjectsHTTPClient(t *testing.T) {
	// The seam works with a stub transport: no server, no sockets. Same
	// endpoint derivation, bearer rule, custom Headers map and
	// dedupe/sort/parse as the live path.
	stub := &stubTransport{
		status: http.StatusOK,
		body:   `{"data":[{"id":"zephyr"},{"id":"alpha"},{"id":"alpha"}]}`,
	}
	client := &http.Client{Transport: stub}
	models, err := discoverModels(context.Background(), protocol.CustomProviderDiscoverPayload{
		BaseURL: "https://provider.test/v1",
		API:     "openai-completions",
		APIKey:  "sk-stub",
		Headers: map[string]string{"X-Tenant": "blue"},
	}, client)
	if err != nil {
		t.Fatal(err)
	}
	if stub.calls != 1 {
		t.Fatalf("stub calls = %d, want 1", stub.calls)
	}
	if stub.got == nil || stub.got.URL.String() != "https://provider.test/v1/models" {
		t.Fatalf("URL = %+v, want https://provider.test/v1/models", stub.got)
	}
	if stub.got.Header.Get("Authorization") != "Bearer sk-stub" {
		t.Errorf("Authorization = %q", stub.got.Header.Get("Authorization"))
	}
	if stub.got.Header.Get("X-Tenant") != "blue" {
		t.Errorf("X-Tenant = %q, want blue", stub.got.Header.Get("X-Tenant"))
	}
	if len(models) != 2 || models[0].ID != "alpha" || models[1].ID != "zephyr" {
		t.Fatalf("models = %+v, want deduped+sorted alpha,zephyr", models)
	}
	for _, m := range models {
		if m.Reasoning {
			t.Errorf("discovered model %q must have reasoning:false", m.ID)
		}
	}
}

func TestDiscoverModelsInjectedAuthHeaderFlag(t *testing.T) {
	// authHeader:false must suppress the bearer through the seam too.
	for _, tc := range []struct {
		name string
		flag *bool
		want string
	}{
		{"unset sends bearer", nil, "Bearer sk-stub"},
		{"explicit true sends bearer", boolPtr(true), "Bearer sk-stub"},
		{"false suppresses bearer", boolPtr(false), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stub := &stubTransport{status: http.StatusOK, body: `[]`}
			if _, err := discoverModels(context.Background(), protocol.CustomProviderDiscoverPayload{
				BaseURL: "https://provider.test", API: "openai-completions",
				APIKey: "sk-stub", AuthHeader: tc.flag,
			}, &http.Client{Transport: stub}); err == nil {
				t.Fatal("empty listing should error, keeping the request observable")
			}
			if stub.got.Header.Get("Authorization") != tc.want {
				t.Errorf("Authorization = %q, want %q", stub.got.Header.Get("Authorization"), tc.want)
			}
		})
	}
}

func TestDiscoverModelsInjectedHTTPErrors(t *testing.T) {
	// Transport-level failure propagates as a discovery error.
	stub := &stubTransport{err: errors.New("dial exploded")}
	if _, err := discoverModels(context.Background(), protocol.CustomProviderDiscoverPayload{
		BaseURL: "https://provider.test", API: "openai-completions",
	}, &http.Client{Transport: stub}); err == nil || !strings.Contains(err.Error(), "dial exploded") {
		t.Fatalf("err = %v, want wrapped transport error", err)
	}
	// Non-200 response propagates with status + truncated body.
	stub = &stubTransport{status: http.StatusUnauthorized, body: "nope"}
	if _, err := discoverModels(context.Background(), protocol.CustomProviderDiscoverPayload{
		BaseURL: "https://provider.test", API: "openai-completions",
	}, &http.Client{Transport: stub}); err == nil || !strings.Contains(err.Error(), "Unauthorized") {
		t.Fatalf("err = %v, want 401 Unauthorized discovery error", err)
	}
}

func TestDiscoveryClientSeamDefaults(t *testing.T) {
	// nil falls back to the historical default (15s timeout); an injected
	// client is returned verbatim (identity, not a rebuilt default).
	def := discoveryClient(nil)
	if def == nil || def.Timeout != discoveryTimeout {
		t.Fatalf("discoveryClient(nil) = %+v, want timeout %s", def, discoveryTimeout)
	}
	injected := &http.Client{Timeout: time.Second}
	if got := discoveryClient(injected); got != injected {
		t.Fatalf("discoveryClient(injected) = %p, want %p", got, injected)
	}
}

func TestCmdCustomProviderDiscoverOffActorUsesInjectedClient(t *testing.T) {
	// The off-actor path is wired to EngineConfig.HTTPClient: discovery
	// runs through the stub transport with no live server.
	dir := t.TempDir()
	stub := &stubTransport{status: http.StatusOK, body: `[{"id":"m-stub"}]`}
	e, err := NewEngine(EngineConfig{
		ConfigDir:  dir,
		Emit:       func(any) {},
		HTTPClient: &http.Client{Transport: stub},
		Updater:    noopUpdater{},
	})
	if err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(protocol.CustomProviderDiscoverPayload{
		BaseURL: "https://provider.test/v1", API: "openai-responses",
	})
	respBytes := e.handleCustomProviderDiscoverOffActor(protocol.Command{Name: protocol.CmdCustomProviderDiscover, Payload: payload})
	var resp protocol.CommandResponse
	if err := json.Unmarshal(respBytes, &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.OK {
		t.Fatalf("discover via injected client failed: %+v", resp.Error)
	}
	var result protocol.CustomProviderDiscoverResult
	pb, _ := json.Marshal(resp.Payload)
	if err := json.Unmarshal(pb, &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Models) != 1 || result.Models[0].ID != "m-stub" {
		t.Fatalf("models = %+v", result.Models)
	}
	if stub.got == nil || stub.got.URL.Path != "/v1/models" {
		t.Fatalf("stub request = %+v, want path /v1/models", stub.got)
	}
}

func TestModelsEndpointJoining(t *testing.T) {
	for baseURL, want := range map[string]string{
		"https://x.test/v1":         "https://x.test/v1/models",
		"https://x.test/v1/":        "https://x.test/v1/models",
		"https://x.test/v1/models":  "https://x.test/v1/models",
		"https://x.test/v1/models/": "https://x.test/v1/models",
	} {
		got, err := modelsEndpoint(baseURL)
		if err != nil {
			t.Fatalf("%s: %v", baseURL, err)
		}
		if got != want {
			t.Errorf("modelsEndpoint(%q) = %q, want %q", baseURL, got, want)
		}
	}
}

// ---------------------------------------------------------------------------
// custom_provider.list
// ---------------------------------------------------------------------------

func TestCmdCustomProviderList(t *testing.T) {
	dir := t.TempDir()
	yamlText := `provider: myproxy
providers:
  myproxy:
    baseUrl: https://proxy.example.com/v1
    api: openai-completions
    apiKey: sk-x
    authHeader: false
    contextWindow: 128000
    headers:
      X-Tenant: blue
    models:
      - id: m1
        name: Model One
        contextWindow: 32000
      - id: m2
        reasoning: true
  anthropic:
    baseUrl: https://proxy.internal/anthropic
`
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(yamlText), 0o600); err != nil {
		t.Fatal(err)
	}
	e, err := NewEngine(EngineConfig{ConfigDir: dir, Emit: func(any) {}, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}

	payload, _ := json.Marshal(struct{}{})
	respCh := make(chan []byte, 1)
	e.cmdCustomProviderList(protocol.Command{Name: protocol.CmdCustomProviderList, Payload: payload}, respCh)
	var resp protocol.CommandResponse
	if err := json.Unmarshal(<-respCh, &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.OK {
		t.Fatalf("list failed: %+v", resp.Error)
	}
	var result protocol.CustomProviderListResult
	pb, _ := json.Marshal(resp.Payload)
	if err := json.Unmarshal(pb, &result); err != nil {
		t.Fatal(err)
	}
	// Only the custom id is listed — the built-in override entry is not.
	if len(result.Providers) != 1 || result.Providers[0].ID != "myproxy" {
		t.Fatalf("providers = %+v", result.Providers)
	}
	p := result.Providers[0]
	if p.APIKey != "sk-x" || p.Headers["X-Tenant"] != "blue" {
		t.Errorf("entry not fully reported: %+v", p)
	}
	if len(p.Models) != 2 || !p.Models[1].Reasoning {
		t.Errorf("models not reported: %+v", p.Models)
	}
	// Passthrough fields the form does not edit must be reported verbatim,
	// so a structured save round-trips the whole entry (regression: the UI
	// used to rewrite the entry from the fixed form shape and drop them).
	if p.AuthHeader == nil || *p.AuthHeader {
		t.Errorf("authHeader = %v, want false", p.AuthHeader)
	}
	if cw, ok := p.Extra["contextWindow"].(float64); !ok || cw != 128000 {
		t.Errorf("extra contextWindow = %v, want 128000", p.Extra["contextWindow"])
	}
	if len(p.RawModels) != 2 {
		t.Fatalf("rawModels = %+v", p.RawModels)
	}
	if p.RawModels[0]["name"] != "Model One" {
		t.Errorf("raw model name = %v", p.RawModels[0]["name"])
	}
	if cw, ok := p.RawModels[0]["contextWindow"].(float64); !ok || cw != 32000 {
		t.Errorf("raw model contextWindow = %v", p.RawModels[0]["contextWindow"])
	}
	if _, ok := p.RawModels[1]["reasoning"]; !ok {
		t.Errorf("raw model 2 missing reasoning: %+v", p.RawModels[1])
	}
	// Form metadata: known APIs + built-in ids.
	if len(result.APIs) == 0 || len(result.BuiltinIDs) == 0 {
		t.Fatal("apis/builtinIds empty")
	}
	found := false
	for _, a := range result.APIs {
		if a == "openai-completions" {
			found = true
		}
	}
	if !found {
		t.Errorf("apis missing openai-completions: %v", result.APIs)
	}
}

// ---------------------------------------------------------------------------
// auth.status / auth.models integration
// ---------------------------------------------------------------------------

func TestCustomProviderStatuses(t *testing.T) {
	cfg, _ := parseSettingsYAML(`provider: myproxy
providers:
  myproxy:
    baseUrl: https://x.test/v1
    api: openai-completions
  anthropic:
    baseUrl: https://proxy.internal/anthropic
`)
	got := customProviderStatuses(cfg)
	if len(got) != 1 || got[0].ID != "myproxy" {
		t.Fatalf("statuses = %+v", got)
	}
	if !got[0].Configured || got[0].Type != "custom" || got[0].Source != "settings.yaml" {
		t.Errorf("status = %+v", got[0])
	}
	if got[0].Name != "myproxy" {
		t.Errorf("name fallback = %q", got[0].Name)
	}
}

func TestMergeCustomProvidersDedupsHelperList(t *testing.T) {
	cfg, _ := parseSettingsYAML(`provider: myproxy
providers:
  myproxy:
    baseUrl: https://x.test/v1
    api: openai-completions
`)
	// The login helper's list ALREADY includes the custom provider (its
	// ModelRuntime reads models.json, which materializes providers: entries):
	// auth.status must not list it twice.
	helper := []protocol.AuthProviderStatus{
		{ID: "anthropic", Type: "built-in"},
		{ID: "myproxy", Type: "custom", Source: "models.json"},
	}
	got := mergeCustomProviders(helper, cfg)
	if len(got) != 2 {
		t.Fatalf("providers = %+v (want 2, duplicate id appended)", got)
	}
	if got[1].ID != "myproxy" || got[1].Source != "models.json" {
		t.Errorf("helper entry must be kept as-is: %+v", got[1])
	}
	// The helper's slice is not modified in place beyond the append.
	if len(helper) != 2 {
		t.Errorf("input slice mutated: %+v", helper)
	}
}

func TestMergeCustomProvidersAppendsWhenHelperOmits(t *testing.T) {
	cfg, _ := parseSettingsYAML(`provider: myproxy
providers:
  myproxy:
    baseUrl: https://x.test/v1
    api: openai-completions
`)
	got := mergeCustomProviders([]protocol.AuthProviderStatus{{ID: "anthropic"}}, cfg)
	if len(got) != 2 || got[1].ID != "myproxy" || got[1].Type != "custom" || got[1].Source != "settings.yaml" {
		t.Fatalf("providers = %+v (custom provider must be appended once)", got)
	}
}

func TestCmdAuthModelsCustomProvider(t *testing.T) {
	dir := t.TempDir()
	yamlText := `provider: myproxy
providers:
  myproxy:
    baseUrl: https://x.test/v1
    api: openai-completions
    models:
      - id: m1
`
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(yamlText), 0o600); err != nil {
		t.Fatal(err)
	}
	e, err := NewEngine(EngineConfig{ConfigDir: dir, Emit: func(any) {}, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	// The custom path must answer WITHOUT the login helper (which is not
	// running here) — a helper error would prove the branch was missed.
	payload, _ := json.Marshal(protocol.AuthModelsPayload{Provider: "myproxy"})
	respCh := make(chan []byte, 1)
	e.cmdAuthModels(protocol.Command{Name: protocol.CmdAuthModels, Payload: payload}, respCh)
	var resp protocol.CommandResponse
	if err := json.Unmarshal(<-respCh, &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.OK {
		t.Fatalf("auth.models for custom provider failed: %+v", resp.Error)
	}
	var body struct {
		Models []protocol.AuthModel `json:"models"`
	}
	pb, _ := json.Marshal(resp.Payload)
	if err := json.Unmarshal(pb, &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Models) != 1 || body.Models[0].ID != "m1" || body.Models[0].Provider != "myproxy" {
		t.Fatalf("models = %+v", body.Models)
	}
}

// ---------------------------------------------------------------------------
// validation: zero-model custom entry (issue #105 decision (a))
// ---------------------------------------------------------------------------

func TestValidateCustomProviderZeroModelsWarns(t *testing.T) {
	yamlText := `provider: myproxy
providers:
  myproxy:
    baseUrl: https://x.test/v1
    api: openai-completions
`
	s, msgs := problemsFor(t, yamlText, noEnv)
	if hasSeverity(msgs, "error") {
		t.Fatalf("zero-model custom provider with baseUrl+api must not error, got %v", msgs)
	}
	if !containsMsg(msgs, "no models: entries yet") {
		t.Fatalf("expected the zero-models warning, got %v", msgs)
	}
	if len(s.Providers["myproxy"].Models) != 0 {
		t.Fatal("models should be empty")
	}
}

func TestValidateCustomProviderZeroModelsStillErrorsWithoutBaseURL(t *testing.T) {
	// No baseUrl/api → the existing structural errors still apply; the
	// zero-models line stays an error because the entry is incomplete.
	_, msgs := problemsFor(t, "provider: myproxy\nproviders:\n  myproxy: {}\n", noEnv)
	if !containsMsg(msgs, "at least one models:") {
		t.Fatalf("expected the models error for an incomplete entry, got %v", msgs)
	}
}

// TestCmdCustomProviderListNonCanonicalModelKeys is the regression guard for
// the review finding that a model entry whose managed `id:` key is not on the
// dash line was silently dropped (the frontend's former minimal YAML parser
// only read `id` from `- id: …`). Parsing now belongs to the backend's real
// YAML parser (yaml.v3), which accepts any key order and a space before the
// colon — such entries must be listed, not lost to the next panel edit.
func TestCmdCustomProviderListNonCanonicalModelKeys(t *testing.T) {
	dir := t.TempDir()
	yamlText := `provider: myproxy
providers:
  myproxy:
    baseUrl: https://proxy.example.com/v1
    api: openai-completions
    models:
      - reasoning: true
        id: my-model
      - id : spaced-colon
        reasoning: false
bashWhitelist: [ls]
`
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(yamlText), 0o600); err != nil {
		t.Fatal(err)
	}
	e, err := NewEngine(EngineConfig{ConfigDir: dir, Emit: func(any) {}, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}

	payload, _ := json.Marshal(struct{}{})
	respCh := make(chan []byte, 1)
	e.cmdCustomProviderList(protocol.Command{Name: protocol.CmdCustomProviderList, Payload: payload}, respCh)
	var resp protocol.CommandResponse
	if err := json.Unmarshal(<-respCh, &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.OK {
		t.Fatalf("list failed: %+v", resp.Error)
	}
	var result protocol.CustomProviderListResult
	pb, _ := json.Marshal(resp.Payload)
	if err := json.Unmarshal(pb, &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Providers) != 1 {
		t.Fatalf("providers = %+v", result.Providers)
	}
	models := result.Providers[0].Models
	if len(models) != 2 {
		t.Fatalf("models = %+v, want both entries (no silent drop)", models)
	}
	if models[0].ID != "my-model" || !models[0].Reasoning {
		t.Errorf("model 0 = %+v, want id my-model with reasoning", models[0])
	}
	if models[1].ID != "spaced-colon" {
		t.Errorf("model 1 = %+v, want id spaced-colon (space before colon)", models[1])
	}
	// The raw model maps round-trip so a panel edit re-emits the entries
	// instead of deleting them.
	raw := result.Providers[0].RawModels
	if len(raw) != 2 || raw[0]["id"] != "my-model" || raw[1]["id"] != "spaced-colon" {
		t.Errorf("rawModels = %+v", raw)
	}
}
