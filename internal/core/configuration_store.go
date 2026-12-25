package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

const (
	configurationMigrationMarker = "provider-configuration-v1"
	configurationBackupName      = "settings.yaml.pre-ui-config-backup"
	customCredentialsName        = "custom-credentials.json"
)

// customCredential is backend-only. It is never included in protocol payloads.
type customCredential struct {
	APIKey  string            `json:"apiKey,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
}

func cloneCustomCredential(credential customCredential) customCredential {
	headers := make(map[string]string, len(credential.Headers))
	for name, value := range credential.Headers {
		headers[name] = value
	}
	credential.Headers = headers
	return credential
}

type customCredentialFile struct {
	Providers map[string]customCredential `json:"providers"`
}

func customCredentialsPath(configDir string) string {
	return filepath.Join(configDir, customCredentialsName)
}

func loadCustomCredentials(configDir string) (map[string]customCredential, error) {
	data, err := os.ReadFile(customCredentialsPath(configDir))
	if errors.Is(err, os.ErrNotExist) {
		return map[string]customCredential{}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read custom credentials: %w", err)
	}
	var stored customCredentialFile
	if err := json.Unmarshal(data, &stored); err != nil {
		return nil, fmt.Errorf("parse custom credentials: %w", err)
	}
	if stored.Providers == nil {
		stored.Providers = map[string]customCredential{}
	}
	if err := os.Chmod(customCredentialsPath(configDir), 0o600); err != nil {
		return nil, fmt.Errorf("chmod custom credentials: %w", err)
	}
	return stored.Providers, nil
}

func saveCustomCredentials(configDir string, credentials map[string]customCredential) error {
	data, err := json.MarshalIndent(customCredentialFile{Providers: credentials}, "", "  ")
	if err != nil {
		return fmt.Errorf("encode custom credentials: %w", err)
	}
	data = append(data, '\n')
	path := customCredentialsPath(configDir)
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return fmt.Errorf("write custom credentials: %w", err)
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("chmod custom credentials: %w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("replace custom credentials: %w", err)
	}
	return nil
}

// ensureConfigurationBackup stores a byte-for-byte copy of settings.yaml
// before migration rewrites it. The copy is written to a temporary file and
// atomically renamed into place, so a failed write can never leave a partial
// backup behind. An existing backup that already holds the current bytes is
// an interrupted earlier attempt and is kept as-is. A backup that differs is
// stale: settings.yaml changed after the snapshot was taken, so the backup is
// refreshed to the bytes the migration is about to rewrite. Migration never
// stops over a differing backup — the marker is absent, which means no
// earlier attempt completed, and settings.yaml is the authoritative copy.
// This also keeps a failed marker write from wedging startup: the next start
// simply refreshes the stale backup and re-runs the migration.
func ensureConfigurationBackup(configDir string, original []byte) error {
	backup := filepath.Join(configDir, configurationBackupName)
	if existing, err := os.ReadFile(backup); err == nil {
		if bytes.Equal(existing, original) {
			return nil
		}
		// A differing backup is a stale snapshot; fall through and
		// refresh it with the bytes the migration is about to rewrite.
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("configuration backup check failed: %v", err)
	}
	tmp, err := os.CreateTemp(configDir, configurationBackupName+".*.tmp")
	if err != nil {
		return fmt.Errorf("configuration backup failed: %v", err)
	}
	// Remove the temp on any failed step; a successful rename consumes it.
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(original); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("configuration backup failed: %v", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("configuration backup failed: %v", err)
	}
	if err := os.Rename(tmp.Name(), backup); err != nil {
		return fmt.Errorf("configuration backup failed: %v", err)
	}
	return nil
}

// sensitiveHeader reports whether a header may carry secrets. Matching is
// deliberately broad: a false positive only moves the value into the private
// credential store (0600, redacted from list responses), while a false
// negative would leave a secret in plaintext in settings.yaml. Besides the
// explicit keywords, any fragment of the words below counts, so Authorization,
// X-Auth, X-Api-Key, Client-Secret and similar names are all covered.
func sensitiveHeader(name string) bool {
	normalized := strings.ToLower(strings.TrimSpace(name))
	for _, part := range []string{"auth", "key", "token", "secret", "password", "credential"} {
		if strings.Contains(normalized, part) {
			return true
		}
	}
	return false
}

// declaredProviderFields are the provider-level YAML keys that ProviderSettings
// models as typed fields. The inline Extra map only ever holds provider-level
// keys outside this set; the guard below keeps a colliding key from being
// emitted twice when settings.yaml is written back.
var declaredProviderFields = map[string]bool{
	"name": true, "baseUrl": true, "api": true, "apiKey": true,
	"authHeader": true, "headers": true, "models": true,
}

// passthroughProviderFields keeps provider-level keys the structured form does
// not edit (pi-specific metadata such as contextWindow, modelOverrides, or
// oauth) so they round-trip untouched instead of being silently deleted on
// save or migration.
func passthroughProviderFields(existing map[string]any) map[string]any {
	if len(existing) == 0 {
		return nil
	}
	passthrough := make(map[string]any, len(existing))
	for name, value := range existing {
		if declaredProviderFields[name] {
			continue
		}
		passthrough[name] = value
	}
	if len(passthrough) == 0 {
		return nil
	}
	return passthrough
}

// countNoun renders "1 model" / "2 models" for the migration notice.
func countNoun(n int, noun string) string {
	if n == 1 {
		return "1 " + noun
	}
	return fmt.Sprintf("%d %ss", n, noun)
}

// configurationMigrationNotice lists what the one-time migration changed, so
// credential moves and new per-model defaults are never silent. Unlike the
// warning loadStructuredConfiguration returns (which blocks structured saves
// until settings.yaml is repaired), a notice is informational only.
func configurationMigrationNotice(apiKeys, headers, models int) string {
	var moved []string
	if apiKeys > 0 {
		moved = append(moved, countNoun(apiKeys, "API key"))
	}
	if headers > 0 {
		moved = append(moved, countNoun(headers, "sensitive header"))
	}
	var parts []string
	if len(moved) > 0 {
		parts = append(parts, "moved "+strings.Join(moved, ", ")+" into the private credential store")
	}
	if models > 0 {
		parts = append(parts, "defaulted reasoning on for "+countNoun(models, "model")+" that had no reasoning setting")
	}
	if len(parts) == 0 {
		return ""
	}
	return "settings migration: " + strings.Join(parts, "; ")
}

func environmentBashWhitelist() []string {
	extra := os.Getenv("COCONUT_BASH_WHITELIST")
	if extra == "" {
		return nil
	}
	return strings.Split(extra, ",")
}

// loadStructuredConfiguration performs the one-time legacy migration. YAML is
// still the private persistence format, but no raw YAML or credentials leave
// the backend. Invalid YAML remains untouched and produces a startup warning.
// The final return value is an informational notice listing what the migration
// changed; it never blocks a save.
func loadStructuredConfiguration(configDir string) (Settings, string, map[string]customCredential, string, string) {
	original, readErr := os.ReadFile(settingsPath(configDir))
	cfg, raw := loadSettingsYAML(configDir)
	credentials, credentialErr := loadCustomCredentials(configDir)
	if credentialErr != nil {
		return cfg, raw, map[string]customCredential{}, credentialErr.Error(), ""
	}
	if readErr == nil {
		_, problems := parseSettingsYAML(string(original))
		if HasErrors(problems) {
			// No backup exists yet at this point (the migration has not run),
			// so the message must not offer to restore one.
			warning := "Legacy settings.yaml is invalid; it was left untouched. Fix the file before using structured configuration."
			return cfg, raw, credentials, warning, ""
		}
	}
	if _, err := os.Stat(filepath.Join(configDir, configurationMigrationMarker)); err == nil {
		return cfg, raw, credentials, "", ""
	} else if !errors.Is(err, os.ErrNotExist) {
		return cfg, raw, credentials, fmt.Sprintf("configuration migration check failed: %v", err), ""
	}

	if readErr == nil {
		if err := ensureConfigurationBackup(configDir, original); err != nil {
			return cfg, raw, credentials, err.Error(), ""
		}
	} else if !errors.Is(readErr, os.ErrNotExist) {
		return cfg, raw, credentials, fmt.Sprintf("configuration migration could not read settings: %v", readErr), ""
	}

	toParse := raw
	if readErr == nil {
		toParse = string(original)
	}
	_, problems := parseSettingsYAML(toParse)
	if HasErrors(problems) {
		warning := "Legacy settings.yaml is invalid; it was left untouched. Fix the file before using structured configuration."
		return cfg, raw, credentials, warning, ""
	}

	movedAPIKeys, movedHeaders, defaultedModels := 0, 0, 0
	for id, provider := range cfg.Providers {
		// Provider-level keys the structured form does not edit round-trip
		// untouched; only the declared fields and credentials are rearranged.
		provider.Extra = passthroughProviderFields(provider.Extra)
		if provider.APIKey != "" {
			movedAPIKeys++
			credential := credentials[id]
			credential.APIKey = provider.APIKey
			credentials[id] = credential
			provider.APIKey = ""
		}
		for name, value := range provider.Headers {
			if !sensitiveHeader(name) {
				continue
			}
			movedHeaders++
			credential := credentials[id]
			if credential.Headers == nil {
				credential.Headers = map[string]string{}
			}
			credential.Headers[name] = value
			credentials[id] = credential
			delete(provider.Headers, name)
		}
		for _, model := range provider.Models {
			// Only a missing key is defaulted. An explicit reasoning: false
			// is a deliberate user choice and must survive the migration.
			if _, ok := model["reasoning"]; !ok {
				model["reasoning"] = true
				defaultedModels++
			}
		}
		cfg.Providers[id] = provider
	}
	if err := saveCustomCredentials(configDir, credentials); err != nil {
		return cfg, raw, credentials, err.Error(), ""
	}
	normalized, err := yaml.Marshal(cfg)
	if err != nil {
		return cfg, raw, credentials, fmt.Sprintf("configuration migration could not encode settings: %v", err), ""
	}
	migrated, _, err := saveSettingsYAML(configDir, string(normalized))
	if err != nil {
		return cfg, raw, credentials, fmt.Sprintf("configuration migration could not save settings: %v", err), ""
	}
	if err := os.WriteFile(filepath.Join(configDir, configurationMigrationMarker), []byte("migrated\n"), 0o600); err != nil {
		return migrated, string(normalized), credentials, fmt.Sprintf("configuration migration marker could not be written: %v", err), ""
	}
	return migrated, string(normalized), credentials, "", configurationMigrationNotice(movedAPIKeys, movedHeaders, defaultedModels)
}

// withCustomCredentials returns a copy suitable for pi's private models.json.
func withCustomCredentials(cfg Settings, credentials map[string]customCredential) Settings {
	providers := make(map[string]ProviderSettings, len(cfg.Providers))
	for id, provider := range cfg.Providers {
		credential := credentials[id]
		if credential.APIKey != "" {
			provider.APIKey = credential.APIKey
		}
		if len(credential.Headers) > 0 {
			headers := make(map[string]string, len(provider.Headers)+len(credential.Headers))
			for name, value := range provider.Headers {
				headers[name] = value
			}
			for name, value := range credential.Headers {
				headers[name] = value
			}
			provider.Headers = headers
		}
		providers[id] = provider
	}
	cfg.Providers = providers
	return cfg
}
