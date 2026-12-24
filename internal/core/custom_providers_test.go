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
	// Deduped + sorted, with Reasoning enabled by default.
	if len(models) != 2 || models[0].ID != "alpha" || models[1].ID != "zephyr" {
		t.Fatalf("models = %+v", models)
	}
	for _, m := range models {
		if !derefBool(m.Reasoning) {
			t.Errorf("discovered model %q must have reasoning:true", m.ID)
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
	status int
	body   string
	err    error
	got    *http.Request
	calls  int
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
		if !derefBool(m.Reasoning) {
			t.Errorf("discovered model %q must have reasoning:true", m.ID)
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
	// Non-200 response propagates status without returning a secret-bearing body.
	stub = &stubTransport{status: http.StatusUnauthorized, body: "nope sk-secret"}
	if _, err := discoverModels(context.Background(), protocol.CustomProviderDiscoverPayload{
		BaseURL: "https://provider.test", API: "openai-completions",
	}, &http.Client{Transport: stub}); err == nil || !strings.Contains(err.Error(), "Unauthorized") || strings.Contains(err.Error(), "sk-secret") {
		t.Fatalf("err = %v, want redacted 401 Unauthorized discovery error", err)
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

func TestCmdCustomProviderDiscoverUsesSavedCredentials(t *testing.T) {
	dir := t.TempDir()
	stub := &stubTransport{status: http.StatusOK, body: `[{"id":"m-stub"}]`}
	settings := `provider: myproxy
providers:
  myproxy:
    baseUrl: https://provider.test/v1
    api: openai-responses
    headers:
      X-Tenant: blue
`
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(settings), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := saveCustomCredentials(dir, map[string]customCredential{
		"myproxy": {APIKey: "sk-saved", Headers: map[string]string{"Authorization": "Bearer saved-secret"}},
	}); err != nil {
		t.Fatal(err)
	}
	e, err := NewEngine(EngineConfig{
		ConfigDir:  dir,
		Emit:       func(any) {},
		HTTPClient: &http.Client{Transport: stub},
		Updater:    noopUpdater{},
	})
	if err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(protocol.CustomProviderDiscoverPayload{ProviderID: "myproxy"})
	respCh := make(chan []byte, 1)
	e.cmdCustomProviderDiscover(protocol.Command{Name: protocol.CmdCustomProviderDiscover, Payload: payload}, respCh)
	respBytes := <-respCh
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
	if len(result.Models) != 1 || result.Models[0].ID != "m-stub" || !derefBool(result.Models[0].Reasoning) {
		t.Fatalf("models = %+v", result.Models)
	}
	if stub.got == nil || stub.got.URL.Path != "/v1/models" {
		t.Fatalf("stub request = %+v, want path /v1/models", stub.got)
	}
	if stub.got.Header.Get("Authorization") != "Bearer saved-secret" || stub.got.Header.Get("X-Tenant") != "blue" {
		t.Fatalf("saved credentials/headers were not used: %+v", stub.got.Header)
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
	if !p.HasAPIKey || p.Headers["X-Tenant"] != "blue" {
		t.Errorf("entry not fully reported: %+v", p)
	}
	if strings.Contains(string(pb), "sk-x") {
		t.Fatal("list response exposed the API key")
	}
	if len(p.Models) != 2 || !derefBool(p.Models[1].Reasoning) {
		t.Errorf("models not reported: %+v", p.Models)
	}
	if p.AuthHeader == nil || *p.AuthHeader {
		t.Errorf("authHeader = %v, want false", p.AuthHeader)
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
	if models[0].ID != "my-model" || !derefBool(models[0].Reasoning) {
		t.Errorf("model 0 = %+v, want id my-model with reasoning", models[0])
	}
	if models[1].ID != "spaced-colon" || derefBool(models[1].Reasoning) {
		t.Errorf("model 1 = %+v, want id spaced-colon (space before colon) with reasoning off", models[1])
	}
	// The wire payload itself must carry the explicit false: an earlier
	// `bool` + omitempty field silently dropped it, and an in-test decode
	// round-trip could not see the omission. Assert on the raw bytes.
	var wire struct {
		Providers []struct {
			Models []map[string]any `json:"models"`
		} `json:"providers"`
	}
	raw, _ := json.Marshal(resp.Payload)
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	if len(wire.Providers) != 1 || len(wire.Providers[0].Models) != 2 {
		t.Fatalf("wire payload = %s", raw)
	}
	if v, ok := wire.Providers[0].Models[1]["reasoning"]; !ok || v != false {
		t.Errorf("wire reasoning = %v (present: %t), want explicit false", v, ok)
	}
}

// TestCmdCustomProviderReasoningFalseRoundTrip pins the review finding that
// an explicit reasoning: false was dropped from the custom_provider.list wire
// payload (a plain bool with omitempty), the form treated the missing key as
// "default on", and the next save silently re-enabled thinking for a model
// the user deliberately disabled. The false must survive list -> form -> save
// and the auth.models alias must report it too.
func TestCmdCustomProviderReasoningFalseRoundTrip(t *testing.T) {
	dir := t.TempDir()
	yamlText := "provider: myproxy\nproviders:\n  myproxy:\n    baseUrl: https://proxy.example.com/v1\n    api: openai-completions\n    models:\n      - id: m1\n        name: Model One\n        reasoning: false\n      - id: m2\n"
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(yamlText), 0o600); err != nil {
		t.Fatal(err)
	}
	e, err := NewEngine(EngineConfig{ConfigDir: dir, Emit: func(any) {}, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}

	// List: an explicit false must reach the wire, and a missing key must
	// stay absent (it means "default on" downstream).
	respCh := make(chan []byte, 1)
	e.cmdCustomProviderList(protocol.Command{Name: protocol.CmdCustomProviderList, Payload: json.RawMessage(`{}`)}, respCh)
	listResp := decodeStructuredCommandResponse(t, <-respCh)
	if !listResp.OK {
		t.Fatalf("list failed: %+v", listResp.Error)
	}
	var listed protocol.CustomProviderListResult
	decodeStructuredCommandPayload(t, listResp, &listed)
	if len(listed.Providers) != 1 || len(listed.Providers[0].Models) != 2 {
		t.Fatalf("listed = %+v", listed.Providers)
	}
	m1, m2 := listed.Providers[0].Models[0], listed.Providers[0].Models[1]
	if m1.Reasoning == nil || *m1.Reasoning {
		t.Fatalf("m1 reasoning = %+v, want explicit false", m1.Reasoning)
	}
	// The startup migration defaults a missing reasoning key on (it records
	// the change in its notice), so m2 is listed as true rather than dropped
	// from the wire payload.
	if m2.Reasoning == nil || !*m2.Reasoning {
		t.Fatalf("m2 reasoning = %+v, want the migration default true", m2.Reasoning)
	}
	var wire struct {
		Providers []struct {
			Models []map[string]any `json:"models"`
		} `json:"providers"`
	}
	raw, _ := json.Marshal(listed)
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	if len(wire.Providers) != 1 || len(wire.Providers[0].Models) != 2 {
		t.Fatalf("wire payload = %s", raw)
	}
	if v, ok := wire.Providers[0].Models[0]["reasoning"]; !ok || v != false {
		t.Errorf("wire reasoning = %v (present: %t), want explicit false", v, ok)
	}

	// auth.models reports the same custom-provider entries; the false must
	// survive that payload too.
	modelsPayload, _ := json.Marshal(protocol.AuthModelsPayload{Provider: "myproxy"})
	respCh = make(chan []byte, 1)
	e.cmdAuthModels(protocol.Command{Name: protocol.CmdAuthModels, Payload: modelsPayload}, respCh)
	modelsResp := decodeStructuredCommandResponse(t, <-respCh)
	if !modelsResp.OK {
		t.Fatalf("auth.models failed: %+v", modelsResp.Error)
	}
	rawModels, _ := json.Marshal(modelsResp.Payload)
	if !strings.Contains(string(rawModels), `"reasoning":false`) {
		t.Fatalf("auth.models payload dropped the explicit false: %s", rawModels)
	}

	// Save: re-submitting the listed values must keep reasoning: false in
	// settings.yaml instead of flipping it to true.
	savePayload, _ := json.Marshal(protocol.CustomProviderSavePayload{
		ID: "myproxy", OriginalID: "myproxy",
		BaseURL: "https://proxy.example.com/v1", API: "openai-completions",
		Models: []protocol.CustomProviderModelInput{{ID: "m1", Name: "Model One", Reasoning: m1.Reasoning}},
	})
	respCh = make(chan []byte, 1)
	e.cmdCustomProviderSave(protocol.Command{Name: protocol.CmdCustomProviderSave, Payload: savePayload}, respCh)
	if resp := decodeStructuredCommandResponse(t, <-respCh); !resp.OK {
		t.Fatalf("save failed: %+v", resp.Error)
	}
	saved, err := os.ReadFile(filepath.Join(dir, "settings.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(saved), "reasoning: false") || strings.Contains(string(saved), "reasoning: true\n") {
		t.Fatalf("save did not preserve the explicit reasoning: false:\n%s", saved)
	}
}

// Saved credentials may only travel to the endpoint and API they were saved
// for. An edited form that names a different endpoint (for example, the URL
// changed while editing a provider) must not receive the saved API key or
// sensitive header values.
func TestCmdCustomProviderDiscoverWithholdsSavedCredentialsOnEndpointChange(t *testing.T) {
	dir := t.TempDir()
	stub := &stubTransport{status: http.StatusOK, body: `[{"id":"m-stub"}]`}
	settings := "provider: myproxy\nproviders:\n  myproxy:\n    baseUrl: https://old.example.com/v1\n    api: openai-responses\n    headers:\n      X-Tenant: blue\n"
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(settings), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := saveCustomCredentials(dir, map[string]customCredential{
		"myproxy": {APIKey: "sk-saved", Headers: map[string]string{"Authorization": "Bearer saved-secret"}},
	}); err != nil {
		t.Fatal(err)
	}
	e, err := NewEngine(EngineConfig{
		ConfigDir:  dir,
		Emit:       func(any) {},
		HTTPClient: &http.Client{Transport: stub},
		Updater:    noopUpdater{},
	})
	if err != nil {
		t.Fatal(err)
	}

	// A request that names a different base URL is a new destination: the
	// saved credential must not follow it.
	payload, _ := json.Marshal(protocol.CustomProviderDiscoverPayload{
		ProviderID: "myproxy",
		BaseURL:    "https://new.example.com/v1",
		API:        "openai-responses",
	})
	respCh := make(chan []byte, 1)
	e.cmdCustomProviderDiscover(protocol.Command{Name: protocol.CmdCustomProviderDiscover, Payload: payload}, respCh)
	if resp := decodeStructuredCommandResponse(t, <-respCh); !resp.OK {
		t.Fatalf("discover via changed endpoint failed: %+v", resp.Error)
	}
	if stub.got == nil || stub.got.URL.Host != "new.example.com" {
		t.Fatalf("stub request = %+v, want host new.example.com", stub.got)
	}
	if got := stub.got.Header.Get("Authorization"); got != "" {
		t.Fatalf("saved credential leaked to the changed endpoint: Authorization = %q", got)
	}
	if got := stub.got.Header.Get("X-Tenant"); got != "blue" {
		t.Fatalf("non-sensitive provider header was dropped: %+v", stub.got.Header)
	}

	// A request that still targets the saved endpoint keeps the saved
	// credentials, including when the base URL is not restated explicitly.
	payload, _ = json.Marshal(protocol.CustomProviderDiscoverPayload{ProviderID: "myproxy"})
	respCh = make(chan []byte, 1)
	e.cmdCustomProviderDiscover(protocol.Command{Name: protocol.CmdCustomProviderDiscover, Payload: payload}, respCh)
	if resp := decodeStructuredCommandResponse(t, <-respCh); !resp.OK {
		t.Fatalf("discover via the saved endpoint failed: %+v", resp.Error)
	}
	if stub.got == nil || stub.got.URL.Host != "old.example.com" {
		t.Fatalf("stub request = %+v, want host old.example.com", stub.got)
	}
	if got := stub.got.Header.Get("Authorization"); got != "Bearer saved-secret" {
		t.Fatalf("saved credentials were not used on the saved endpoint: Authorization = %q", got)
	}
}

// A discover request that explicitly names a different API for the saved
// provider is also a new destination and gets no saved credentials.
func TestCmdCustomProviderDiscoverWithholdsSavedCredentialsOnAPIChange(t *testing.T) {
	dir := t.TempDir()
	stub := &stubTransport{status: http.StatusOK, body: `[{"id":"m-stub"}]`}
	settings := "provider: myproxy\nproviders:\n  myproxy:\n    baseUrl: https://provider.test/v1\n    api: openai-completions\n"
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(settings), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := saveCustomCredentials(dir, map[string]customCredential{
		"myproxy": {APIKey: "sk-saved"},
	}); err != nil {
		t.Fatal(err)
	}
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
		ProviderID: "myproxy",
		BaseURL:    "https://provider.test/v1",
		API:        "openai-responses",
	})
	respCh := make(chan []byte, 1)
	e.cmdCustomProviderDiscover(protocol.Command{Name: protocol.CmdCustomProviderDiscover, Payload: payload}, respCh)
	if resp := decodeStructuredCommandResponse(t, <-respCh); !resp.OK {
		t.Fatalf("discover via changed API failed: %+v", resp.Error)
	}
	if stub.got == nil || stub.got.Header.Get("Authorization") != "" {
		t.Fatalf("saved credential leaked after the API changed: %+v", stub.got)
	}
}
