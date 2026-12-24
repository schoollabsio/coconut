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
// backup behind. An existing backup is accepted only when it already holds
// the current bytes (an interrupted earlier attempt); a backup that differs
// means settings.yaml changed after the backup was created, so migration
// stops with a warning instead of trusting a stale or partial file.
func ensureConfigurationBackup(configDir string, original []byte) error {
	backup := filepath.Join(configDir, configurationBackupName)
	if existing, err := os.ReadFile(backup); err == nil {
		if bytes.Equal(existing, original) {
			return nil
		}
		return fmt.Errorf("%s already exists but does not match settings.yaml; restore the backup or remove it before migrating", configurationBackupName)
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

func sensitiveHeader(name string) bool {
	normalized := strings.ToLower(strings.TrimSpace(name))
	for _, part := range []string{"authorization", "api-key", "apikey", "token", "secret", "password", "credential"} {
		if strings.Contains(normalized, part) {
			return true
		}
	}
	return false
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
func loadStructuredConfiguration(configDir string) (Settings, string, map[string]customCredential, string) {
	original, readErr := os.ReadFile(settingsPath(configDir))
	cfg, raw := loadSettingsYAML(configDir)
	credentials, credentialErr := loadCustomCredentials(configDir)
	if credentialErr != nil {
		return cfg, raw, map[string]customCredential{}, credentialErr.Error()
	}
	if readErr == nil {
		_, problems := parseSettingsYAML(string(original))
		if HasErrors(problems) {
			warning := "Legacy settings.yaml is invalid; it was left untouched. Restore the backup or fix the file before using structured configuration."
			return cfg, raw, credentials, warning
		}
	}
	if _, err := os.Stat(filepath.Join(configDir, configurationMigrationMarker)); err == nil {
		return cfg, raw, credentials, ""
	} else if !errors.Is(err, os.ErrNotExist) {
		return cfg, raw, credentials, fmt.Sprintf("configuration migration check failed: %v", err)
	}

	if readErr == nil {
		if err := ensureConfigurationBackup(configDir, original); err != nil {
			return cfg, raw, credentials, err.Error()
		}
	} else if !errors.Is(readErr, os.ErrNotExist) {
		return cfg, raw, credentials, fmt.Sprintf("configuration migration could not read settings: %v", readErr)
	}

	toParse := raw
	if readErr == nil {
		toParse = string(original)
	}
	_, problems := parseSettingsYAML(toParse)
	if HasErrors(problems) {
		warning := "Legacy settings.yaml is invalid; it was left untouched. Restore the backup or fix the file before using structured configuration."
		return cfg, raw, credentials, warning
	}

	for id, provider := range cfg.Providers {
		provider.Extra = nil // obsolete raw-pi passthrough is intentionally dropped
		if provider.APIKey != "" {
			credential := credentials[id]
			credential.APIKey = provider.APIKey
			credentials[id] = credential
			provider.APIKey = ""
		}
		for name, value := range provider.Headers {
			if !sensitiveHeader(name) {
				continue
			}
			credential := credentials[id]
			if credential.Headers == nil {
				credential.Headers = map[string]string{}
			}
			credential.Headers[name] = value
			credentials[id] = credential
			delete(provider.Headers, name)
		}
		for _, model := range provider.Models {
			if reasoning, ok := model["reasoning"].(bool); !ok || !reasoning {
				model["reasoning"] = true
			}
		}
		cfg.Providers[id] = provider
	}
	if err := saveCustomCredentials(configDir, credentials); err != nil {
		return cfg, raw, credentials, err.Error()
	}
	normalized, err := yaml.Marshal(cfg)
	if err != nil {
		return cfg, raw, credentials, fmt.Sprintf("configuration migration could not encode settings: %v", err)
	}
	migrated, _, err := saveSettingsYAML(configDir, string(normalized))
	if err != nil {
		return cfg, raw, credentials, fmt.Sprintf("configuration migration could not save settings: %v", err)
	}
	if err := os.WriteFile(filepath.Join(configDir, configurationMigrationMarker), []byte("migrated\n"), 0o600); err != nil {
		return migrated, string(normalized), credentials, fmt.Sprintf("configuration migration marker could not be written: %v", err)
	}
	return migrated, string(normalized), credentials, ""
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
