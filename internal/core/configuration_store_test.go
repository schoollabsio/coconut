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
    modelOverrides:
      m2:
        contextWindow: 64000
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

	cfg, raw, credentials, warning, notice := loadStructuredConfiguration(dir)
	if warning != "" {
		t.Fatalf("migration warning: %s", warning)
	}
	if !strings.Contains(notice, "1 API key") || !strings.Contains(notice, "1 sensitive header") || !strings.Contains(notice, "1 model") {
		t.Fatalf("migration notice does not list what changed: %q", notice)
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
	if len(provider.Models) != 2 {
		t.Fatalf("models = %+v", provider.Models)
	}
	// An explicit reasoning: false is a user choice: the migration preserves it.
	if provider.Models[0]["id"] != "m1" || provider.Models[0]["reasoning"] != false {
		t.Fatalf("explicit reasoning: false was overwritten: %+v", provider.Models[0])
	}
	// A missing key is the only case the migration defaults on.
	if provider.Models[1]["id"] != "m2" || provider.Models[1]["reasoning"] != true {
		t.Fatalf("missing reasoning was not defaulted on: %+v", provider.Models[1])
	}
	// Provider-level keys the form does not edit survive the migration.
	if overrides, ok := provider.Extra["modelOverrides"].(map[string]any); !ok || overrides["m2"] == nil {
		t.Fatalf("provider-level passthrough keys were dropped: %+v", provider.Extra)
	}
	if !strings.Contains(raw, "modelOverrides") {
		t.Fatal("migrated settings lost the provider-level modelOverrides key")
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
	legacy := "provider: anthropic\nbashWhitelist: [ls]\nproviders:\n  myproxy:\n    baseUrl: https://proxy.example.com/v1\n    api: openai-completions\n    models:\n      - id: m1\n"
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, _, warning, _ := loadStructuredConfiguration(dir); warning != "" {
		t.Fatal(warning)
	}
	path := filepath.Join(dir, "settings.yaml")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	// The first migration defaulted the missing key on; the user then turns it
	// off explicitly.
	updated := strings.Replace(string(data), "reasoning: true", "reasoning: false", 1)
	if updated == string(data) {
		t.Fatal("the migration did not record the defaulted reasoning key")
	}
	if err := os.WriteFile(path, []byte(updated), 0o600); err != nil {
		t.Fatal(err)
	}
	before := updated
	cfg, _, _, warning, _ := loadStructuredConfiguration(dir)
	if warning != "" {
		t.Fatal(warning)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != before {
		t.Fatal("settings.yaml was rewritten even though the migration marker exists")
	}
	if cfg.Providers["myproxy"].Models[0]["reasoning"] != false {
		t.Fatal("an explicit user Reasoning choice was overwritten")
	}
}

func TestStructuredConfigurationInvalidYAMLUntouched(t *testing.T) {
	dir := t.TempDir()
	invalid := "providers: [\n"
	path := filepath.Join(dir, "settings.yaml")
	if err := os.WriteFile(path, []byte(invalid), 0o600); err != nil {
		t.Fatal(err)
	}
	_, raw, _, warning, _ := loadStructuredConfiguration(dir)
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

	_, raw, _, warning, _ := loadStructuredConfiguration(dir)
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

// A backup that does not hold the current settings.yaml bytes is stale:
// settings.yaml changed after the snapshot was taken (an earlier attempt
// rewrote the file but never completed, or the file was edited since). The
// migration tolerates the stale snapshot and refreshes it, instead of
// blocking startup until the user removes or restores the backup — restoring
// a snapshot would undo a migration that already completed.
func TestStructuredConfigurationMigrationRefreshesStaleBackup(t *testing.T) {
	dir := t.TempDir()
	current := "provider: myproxy\nmodel: myproxy/m9\nbashWhitelist: [ls]\nproviders:\n  myproxy:\n    baseUrl: https://proxy.example.com/v1\n    api: openai-completions\n    apiKey: sk-stale\n    models:\n      - id: m9\n        reasoning: false\n"
	stale := "provider: otherproxy\nmodel: old-model\n"
	path := filepath.Join(dir, "settings.yaml")
	if err := os.WriteFile(path, []byte(current), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, configurationBackupName), []byte(stale), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, _, credentials, warning, notice := loadStructuredConfiguration(dir)
	if warning != "" {
		t.Fatalf("a differing backup blocked migration: %s", warning)
	}
	// The migration ran on the current file: the API key moved into the
	// credential store, the explicit reasoning: false survived untouched, and
	// the marker was written.
	if len(credentials) != 1 || credentials["myproxy"].APIKey != "sk-stale" {
		t.Fatalf("unexpected credential store: %+v", credentials)
	}
	if cfg.Providers["myproxy"].Models[0]["reasoning"] != false {
		t.Fatalf("explicit reasoning: false was overwritten: %+v", cfg.Providers["myproxy"].Models[0])
	}
	if !strings.Contains(notice, "1 API key") {
		t.Fatalf("migration notice does not list the moved key: %q", notice)
	}
	// The refreshed backup holds the pre-rewrite bytes the migration started
	// from, and settings.yaml no longer contains the credential.
	backup, err := os.ReadFile(filepath.Join(dir, configurationBackupName))
	if err != nil {
		t.Fatal(err)
	}
	if string(backup) != current {
		t.Fatal("the stale backup was not refreshed to the pre-rewrite bytes")
	}
	saved, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(saved), "sk-stale") {
		t.Fatal("the migrated settings still contain the API key")
	}
	if _, err := os.Stat(filepath.Join(dir, configurationMigrationMarker)); err != nil {
		t.Fatal(err)
	}
}

// A leftover temp file from a failed backup attempt must never be accepted as
// the backup, and the backup itself is only ever created through the atomic
// temp+rename path.
func TestStructuredConfigurationBackupIgnoresStrayTempFiles(t *testing.T) {
	dir := t.TempDir()
	legacy := "provider: myproxy\nbashWhitelist: [ls]\nproviders:\n  myproxy:\n    baseUrl: https://proxy.example.com/v1\n    api: openai-completions\n    models:\n      - id: m1\n        reasoning: true\n"
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	// A stray partial temp file must not satisfy the backup check.
	if err := os.WriteFile(filepath.Join(dir, configurationBackupName+".123.tmp"), []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, _, warning, _ := loadStructuredConfiguration(dir); warning != "" {
		t.Fatal(warning)
	}
	backup, err := os.ReadFile(filepath.Join(dir, configurationBackupName))
	if err != nil {
		t.Fatal(err)
	}
	if string(backup) != legacy {
		t.Fatal("backup does not contain the current bytes")
	}
	stray, err := os.ReadFile(filepath.Join(dir, configurationBackupName+".123.tmp"))
	if err != nil {
		t.Fatal(err)
	}
	if string(stray) != "partial" {
		t.Fatal("the stray temp file was consumed as the backup")
	}
	if _, err := os.Stat(filepath.Join(dir, configurationMigrationMarker)); err != nil {
		t.Fatal(err)
	}
}

// An existing backup is only trusted when it already holds the current bytes
// (an interrupted earlier attempt).
func TestStructuredConfigurationBackupAcceptsIdenticalBackup(t *testing.T) {
	dir := t.TempDir()
	legacy := "provider: myproxy\nbashWhitelist: [ls]\nproviders:\n  myproxy:\n    baseUrl: https://proxy.example.com/v1\n    api: openai-completions\n    models:\n      - id: m1\n        reasoning: false\n"
	if err := os.WriteFile(filepath.Join(dir, "settings.yaml"), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, configurationBackupName), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, _, credentials, warning, notice := loadStructuredConfiguration(dir)
	if warning != "" {
		t.Fatal(warning)
	}
	if _, err := os.Stat(filepath.Join(dir, configurationMigrationMarker)); err != nil {
		t.Fatal(err)
	}
	backup, err := os.ReadFile(filepath.Join(dir, configurationBackupName))
	if err != nil {
		t.Fatal(err)
	}
	if string(backup) != legacy {
		t.Fatal("the pre-migration bytes were not kept in the backup")
	}
	// Migration normalized the file but the credential store stayed empty.
	if len(cfg.Providers) != 1 || cfg.Providers["myproxy"].APIKey != "" {
		t.Fatalf("unexpected provider view: %+v", cfg.Providers["myproxy"])
	}
	if len(credentials) != 0 {
		t.Fatalf("unexpected credentials: %+v", credentials)
	}
	// An explicit reasoning: false survives the migration untouched, and the
	// notice stays silent because nothing else changed.
	if cfg.Providers["myproxy"].Models[0]["reasoning"] != false {
		t.Fatalf("explicit reasoning: false was overwritten: %+v", cfg.Providers["myproxy"].Models[0])
	}
	if notice != "" {
		t.Fatalf("notice = %q, want nothing to report", notice)
	}
}
