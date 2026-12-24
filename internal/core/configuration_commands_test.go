package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

func newStructuredCommandEngine(t *testing.T, dir string) *Engine {
	t.Helper()
	e, err := NewEngine(EngineConfig{ConfigDir: dir, Emit: func(any) {}, Updater: noopUpdater{}})
	if err != nil {
		t.Fatal(err)
	}
	return e
}

func decodeStructuredCommandResponse(t *testing.T, raw []byte) protocol.CommandResponse {
	t.Helper()
	var resp protocol.CommandResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		t.Fatal(err)
	}
	return resp
}

func decodeStructuredCommandPayload(t *testing.T, resp protocol.CommandResponse, target any) {
	t.Helper()
	raw, _ := json.Marshal(resp.Payload)
	if err := json.Unmarshal(raw, target); err != nil {
		t.Fatal(err)
	}
}

func TestStructuredCustomProviderSaveListRemove(t *testing.T) {
	dir := t.TempDir()
	e := newStructuredCommandEngine(t, dir)
	payload, _ := json.Marshal(protocol.CustomProviderSavePayload{
		ID: "myproxy", BaseURL: "https://proxy.example.com/v1", API: "openai-completions",
		APIKey:  "sk-secret",
		Headers: map[string]string{"Authorization": "Bearer header-secret", "X-Tenant": "blue"},
		Models:  []protocol.CustomProviderModelInput{{ID: "m1"}, {ID: "m2", Reasoning: boolPtr(false)}},
	})
	respCh := make(chan []byte, 1)
	e.cmdCustomProviderSave(protocol.Command{ID: "save", Name: protocol.CmdCustomProviderSave, Payload: payload}, respCh)
	resp := decodeStructuredCommandResponse(t, <-respCh)
	if !resp.OK {
		t.Fatalf("save failed: %+v", resp.Error)
	}
	settings, err := os.ReadFile(filepath.Join(dir, "settings.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(settings), "sk-secret") || strings.Contains(string(settings), "header-secret") {
		t.Fatal("settings.yaml contains custom-provider credentials")
	}
	credentials, err := loadCustomCredentials(dir)
	if err != nil {
		t.Fatal(err)
	}
	if credentials["myproxy"].APIKey != "sk-secret" || credentials["myproxy"].Headers["Authorization"] != "Bearer header-secret" {
		t.Fatalf("saved credentials = %+v", credentials["myproxy"])
	}
	info, err := os.Stat(filepath.Join(dir, customCredentialsName))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("credential file mode = %o", info.Mode().Perm())
	}

	respCh = make(chan []byte, 1)
	e.cmdCustomProviderList(protocol.Command{ID: "list", Name: protocol.CmdCustomProviderList, Payload: json.RawMessage(`{}`)}, respCh)
	listResp := decodeStructuredCommandResponse(t, <-respCh)
	var list protocol.CustomProviderListResult
	decodeStructuredCommandPayload(t, listResp, &list)
	if len(list.Providers) != 1 {
		t.Fatalf("providers = %+v", list.Providers)
	}
	provider := list.Providers[0]
	if !provider.HasAPIKey || len(provider.ProtectedHeaders) != 1 || provider.ProtectedHeaders[0] != "Authorization" {
		t.Fatalf("redacted provider = %+v", provider)
	}
	if provider.Headers["X-Tenant"] != "blue" || len(provider.Headers) != 1 {
		t.Fatalf("non-secret headers = %+v", provider.Headers)
	}
	if len(provider.Models) != 2 || !provider.Models[0].Reasoning || provider.Models[1].Reasoning {
		t.Fatalf("model Reasoning values = %+v", provider.Models)
	}
	rawResponse, _ := json.Marshal(listResp.Payload)
	if strings.Contains(string(rawResponse), "sk-secret") || strings.Contains(string(rawResponse), "header-secret") {
		t.Fatal("list response exposed credentials")
	}

	respCh = make(chan []byte, 1)
	e.cmdCustomProviderRemove(protocol.Command{ID: "remove", Name: protocol.CmdCustomProviderRemove, Payload: json.RawMessage(`{"id":"myproxy"}`)}, respCh)
	removeResp := decodeStructuredCommandResponse(t, <-respCh)
	if !removeResp.OK {
		t.Fatalf("remove failed: %+v", removeResp.Error)
	}
	credentials, err = loadCustomCredentials(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, exists := credentials["myproxy"]; exists {
		t.Fatal("remove left the provider credential behind")
	}
}

func TestStructuredCustomProviderRemoveActiveUsesValidFallback(t *testing.T) {
	dir := t.TempDir()
	e := newStructuredCommandEngine(t, dir)
	save := func(id, model string) {
		payload, _ := json.Marshal(protocol.CustomProviderSavePayload{
			ID: id, BaseURL: "https://" + id + ".example.com/v1", API: "openai-completions",
			Models: []protocol.CustomProviderModelInput{{ID: model}},
		})
		respCh := make(chan []byte, 1)
		e.cmdCustomProviderSave(protocol.Command{ID: "save-" + id, Name: protocol.CmdCustomProviderSave, Payload: payload}, respCh)
		if resp := decodeStructuredCommandResponse(t, <-respCh); !resp.OK {
			t.Fatalf("save %s: %+v", id, resp.Error)
		}
	}
	save("zproxy", "z1")
	save("aproxy", "a1")

	respCh := make(chan []byte, 1)
	e.cmdConfigurationSelect(protocol.Command{
		ID: "select-active", Name: protocol.CmdConfigurationSelect,
		Payload: json.RawMessage(`{"provider":"zproxy","model":"z1"}`),
	}, respCh)
	if resp := decodeStructuredCommandResponse(t, <-respCh); !resp.OK {
		t.Fatalf("select active provider: %+v", resp.Error)
	}

	respCh = make(chan []byte, 1)
	e.cmdCustomProviderRemove(protocol.Command{
		ID: "remove-active", Name: protocol.CmdCustomProviderRemove,
		Payload: json.RawMessage(`{"id":"zproxy"}`),
	}, respCh)
	if resp := decodeStructuredCommandResponse(t, <-respCh); !resp.OK {
		t.Fatalf("remove active provider: %+v", resp.Error)
	}

	if got := e.state.settings.Provider; got != "aproxy" {
		t.Fatalf("active provider = %q, want aproxy", got)
	}
	if got := e.state.settings.Model; got != "a1" {
		t.Fatalf("active model = %q, want a1", got)
	}
	saved, _ := loadSettingsYAML(dir)
	if saved.Provider != "aproxy" || saved.Model != "a1" {
		t.Fatalf("persisted provider/model = %q/%q, want aproxy/a1", saved.Provider, saved.Model)
	}
	if _, exists := saved.Providers["zproxy"]; exists {
		t.Fatal("removed provider remains in settings")
	}
	credentials, err := loadCustomCredentials(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, exists := credentials["zproxy"]; exists {
		t.Fatal("removed provider credentials remain")
	}

	respCh = make(chan []byte, 1)
	e.cmdCustomProviderRemove(protocol.Command{
		ID: "remove-last-active", Name: protocol.CmdCustomProviderRemove,
		Payload: json.RawMessage(`{"id":"aproxy"}`),
	}, respCh)
	if resp := decodeStructuredCommandResponse(t, <-respCh); !resp.OK {
		t.Fatalf("remove last active provider: %+v", resp.Error)
	}
	if got := e.state.settings.Provider; got != "anthropic" {
		t.Fatalf("last-provider fallback = %q, want anthropic", got)
	}
	saved, _ = loadSettingsYAML(dir)
	if saved.Provider != "anthropic" || saved.Model != "" {
		t.Fatalf("last-provider persisted selection = %q/%q, want anthropic/empty", saved.Provider, saved.Model)
	}
}

func TestStructuredCustomProviderSaveRejectsBlankModelID(t *testing.T) {
	dir := t.TempDir()
	e := newStructuredCommandEngine(t, dir)
	payload, _ := json.Marshal(protocol.CustomProviderSavePayload{
		ID: "myproxy", BaseURL: "https://proxy.example.com/v1", API: "openai-completions",
		Models: []protocol.CustomProviderModelInput{{ID: " "}},
	})
	respCh := make(chan []byte, 1)
	e.cmdCustomProviderSave(protocol.Command{ID: "save-blank", Name: protocol.CmdCustomProviderSave, Payload: payload}, respCh)
	resp := decodeStructuredCommandResponse(t, <-respCh)
	if resp.OK || resp.Error == nil || resp.Error.Code != "bad_payload" {
		t.Fatalf("blank model save response = %+v", resp)
	}
	credentials, err := loadCustomCredentials(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, exists := credentials["myproxy"]; exists {
		t.Fatal("blank model save created provider credentials")
	}
	settings, err := os.ReadFile(filepath.Join(dir, "settings.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(settings), "myproxy") {
		t.Fatalf("blank model save persisted provider: %s", settings)
	}
}

func TestStructuredCustomProviderSaveRollsBackCredentialsOnSettingsFailure(t *testing.T) {
	dir := t.TempDir()
	e := newStructuredCommandEngine(t, dir)
	payload, _ := json.Marshal(protocol.CustomProviderSavePayload{
		ID: "myproxy", BaseURL: "https://proxy.example.com/v1", API: "openai-completions",
		APIKey: "sk-one", Headers: map[string]string{"Authorization": "Bearer one"},
		Models: []protocol.CustomProviderModelInput{{ID: "m1"}},
	})
	respCh := make(chan []byte, 1)
	e.cmdCustomProviderSave(protocol.Command{ID: "save-one", Name: protocol.CmdCustomProviderSave, Payload: payload}, respCh)
	if resp := decodeStructuredCommandResponse(t, <-respCh); !resp.OK {
		t.Fatalf("initial save failed: %+v", resp.Error)
	}
	before, err := loadCustomCredentials(dir)
	if err != nil {
		t.Fatal(err)
	}

	if err := os.Remove(filepath.Join(dir, "settings.yaml")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "settings.yaml"), 0o700); err != nil {
		t.Fatal(err)
	}
	payload, _ = json.Marshal(protocol.CustomProviderSavePayload{
		ID: "myproxy", BaseURL: "https://proxy.example.com/v1", API: "openai-completions",
		OriginalID: "myproxy", APIKey: "sk-two", Headers: map[string]string{"Authorization": "Bearer two"},
		Models: []protocol.CustomProviderModelInput{{ID: "m1"}},
	})
	e.cmdCustomProviderSave(protocol.Command{ID: "save-two", Name: protocol.CmdCustomProviderSave, Payload: payload}, respCh)
	resp := decodeStructuredCommandResponse(t, <-respCh)
	if resp.OK || resp.Error == nil || resp.Error.Code != "persist_failed" {
		t.Fatalf("failed settings write response = %+v, error = %+v", resp, resp.Error)
	}
	after, err := loadCustomCredentials(dir)
	if err != nil {
		t.Fatal(err)
	}
	if after["myproxy"].APIKey != before["myproxy"].APIKey || after["myproxy"].Headers["Authorization"] != before["myproxy"].Headers["Authorization"] {
		t.Fatalf("credential file changed after failed settings save: %+v", after["myproxy"])
	}
	if e.state.customCredentials["myproxy"].APIKey != before["myproxy"].APIKey || e.state.customCredentials["myproxy"].Headers["Authorization"] != before["myproxy"].Headers["Authorization"] {
		t.Fatalf("actor credentials changed after failed settings save: %+v", e.state.customCredentials["myproxy"])
	}
}

func TestStructuredWhitelistSaveSeparatesEnvironmentEntries(t *testing.T) {
	t.Setenv("COCONUT_BASH_WHITELIST", "ls,runtime")
	dir := t.TempDir()
	e := newStructuredCommandEngine(t, dir)
	payload, _ := json.Marshal(protocol.ConfigurationWhitelistSavePayload{Entries: []string{"ls", "custom"}})
	respCh := make(chan []byte, 1)
	e.cmdConfigurationWhitelistSave(protocol.Command{ID: "whitelist", Name: protocol.CmdConfigurationWhitelist, Payload: payload}, respCh)
	resp := decodeStructuredCommandResponse(t, <-respCh)
	if !resp.OK {
		t.Fatalf("whitelist save failed: %+v", resp.Error)
	}
	settings, err := os.ReadFile(filepath.Join(dir, "settings.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(settings), "custom") || strings.Contains(string(settings), "runtime") {
		t.Fatalf("saved whitelist contains the wrong entries:\n%s", settings)
	}
	respCh = make(chan []byte, 1)
	e.cmdConfigurationGet(protocol.Command{ID: "get", Name: protocol.CmdConfigurationGet, Payload: json.RawMessage(`{}`)}, respCh)
	getResp := decodeStructuredCommandResponse(t, <-respCh)
	var configuration protocol.ConfigurationPayload
	decodeStructuredCommandPayload(t, getResp, &configuration)
	if strings.Join(configuration.BashWhitelist, ",") != "ls,custom" || strings.Join(configuration.EnvironmentWhitelist, ",") != "ls,runtime" {
		t.Fatalf("configuration = %+v", configuration)
	}
}
