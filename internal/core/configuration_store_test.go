package core

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jschool/coconut/internal/protocol"
)

func TestStructuredConfigurationMigrationAndCredentialHandoff(t *testing.T) {
	dir := t.TempDir()
	legacy := `provider: myproxy
model: myproxy/m1
bashWhitelist: [ls]
providers:
  myproxy:
    baseUrl: https://proxy.example.com/v1
    api: openai-completions
    apiKey: sk-test
    headers:
      Authorization: Bearer header-secret
      X-Tenant: blue
    models:
      - id: m1
        reasoning: false
      - id: m2
`
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, raw, credentials, warning := loadStructuredConfiguration(dir)
	if warning != "" {
		t.Fatalf("migration warning: %s", warning)
	}
	backup, err := os.ReadFile(filepath.Join(dir, configurationBackupName))
	if err != nil {
		t.Fatal(err)
	}
	if string(backup) != legacy {
		t.Fatal("backup does not contain the original YAML")
	}
	if _, err := os.Stat(filepath.Join(dir, configurationMigrationMarker)); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(raw, "sk-test") || strings.Contains(raw, "header-secret") {
		t.Fatal("migrated settings contain credentials")
	}
	provider := cfg.Providers["myproxy"]
	if provider.APIKey != "" || provider.Headers["Authorization"] != "" {
		t.Fatalf("provider still contains credentials: %+v", provider)
	}
	if provider.Headers["X-Tenant"] != "blue" {
		t.Fatal("non-secret header was not preserved")
	}
	if credentials["myproxy"].APIKey != "sk-test" || credentials["myproxy"].Headers["Authorization"] != "Bearer header-secret" {
		t.Fatalf("credentials were not migrated: %+v", credentials["myproxy"])
	}
	for _, model := range provider.Models {
		if model["reasoning"] != true {
			t.Fatalf("model reasoning was not defaulted on: %+v", model)
		}
	}
	for _, name := range []string{customCredentialsName, "agent/models.json"} {
		if name == "agent/models.json" {
			if err := prepareSidecarConfigWithCredentials(dir, cfg, credentials); err != nil {
				t.Fatal(err)
			}
		}
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("%s mode = %o, want 600", name, info.Mode().Perm())
		}
	}
	if cfg.Providers["myproxy"].APIKey != "" || cfg.Providers["myproxy"].Headers["Authorization"] != "" {
		t.Fatal("models.json preparation mutated actor configuration")
	}
	handoff, err := os.ReadFile(filepath.Join(dir, "agent", "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(handoff), "sk-test") || !strings.Contains(string(handoff), "Bearer header-secret") {
		t.Fatal("credential-aware models.json is missing saved credentials")
	}
}

func TestStructuredConfigurationMigrationRunsOnce(t *testing.T) {
	dir := t.TempDir()
	legacy := "provider: anthropic\nbashWhitelist: [ls]\nproviders:\n  myproxy:\n    baseUrl: https://proxy.example.com/v1\n    api: openai-completions\n    models:\n      - id: m1\n        reasoning: false\n"
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, _, warning := loadStructuredConfiguration(dir); warning != "" {
		t.Fatal(warning)
	}
	path := filepath.Join(dir, "settings.yaml")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	updated := strings.Replace(string(data), "reasoning: true", "reasoning: false", 1)
	if err := os.WriteFile(path, []byte(updated), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, _, _, warning := loadStructuredConfiguration(dir)
	if warning != "" {
		t.Fatal(warning)
	}
	if cfg.Providers["myproxy"].Models[0]["reasoning"] != false {
		t.Fatal("migration ran again and overwrote a user Reasoning choice")
	}
}

func TestStructuredConfigurationInvalidYAMLUntouched(t *testing.T) {
	dir := t.TempDir()
	invalid := "providers: [\n"
	path := filepath.Join(dir, "settings.yaml")
	if err := os.WriteFile(path, []byte(invalid), 0o600); err != nil {
		t.Fatal(err)
	}
	_, raw, _, warning := loadStructuredConfiguration(dir)
	if warning == "" || !strings.Contains(warning, "left untouched") {
		t.Fatalf("warning = %q", warning)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != invalid || raw != invalid {
		t.Fatal("invalid YAML was rewritten")
	}
	if _, err := os.Stat(filepath.Join(dir, configurationMigrationMarker)); !os.IsNotExist(err) {
		t.Fatal("invalid YAML received a migration marker")
	}

	e := newStructuredCommandEngine(t, dir)
	respCh := make(chan []byte, 1)
	e.cmdConfigurationSelect(protocol.Command{ID: "select", Name: protocol.CmdConfigurationSelect, Payload: []byte(`{"provider":"anthropic","model":"claude"}`)}, respCh)
	resp := decodeStructuredCommandResponse(t, <-respCh)
	if resp.OK || resp.Error == nil || resp.Error.Code != "configuration_migration_required" {
		t.Fatalf("structured save response = %+v, error = %+v", resp, resp.Error)
	}
	data, err = os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != invalid {
		t.Fatal("structured save rewrote invalid YAML")
	}
}

func TestStructuredConfigurationInvalidYAMLWithMarkerUntouched(t *testing.T) {
	dir := t.TempDir()
	invalid := "providers: [\n"
	path := filepath.Join(dir, "settings.yaml")
	if err := os.WriteFile(path, []byte(invalid), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, configurationMigrationMarker), []byte("migrated\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	_, raw, _, warning := loadStructuredConfiguration(dir)
	if warning == "" || !strings.Contains(warning, "left untouched") {
		t.Fatalf("warning = %q", warning)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != invalid || raw != invalid {
		t.Fatal("invalid YAML was rewritten with an existing marker")
	}
}
