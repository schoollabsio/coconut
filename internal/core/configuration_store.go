package core

import (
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
		backup := filepath.Join(configDir, configurationBackupName)
		file, err := os.OpenFile(backup, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err == nil {
			_, writeErr := file.Write(original)
			closeErr := file.Close()
			if writeErr != nil {
				return cfg, raw, credentials, fmt.Sprintf("configuration backup failed: %v", writeErr)
			}
			if closeErr != nil {
				return cfg, raw, credentials, fmt.Sprintf("configuration backup failed: %v", closeErr)
			}
		} else if !errors.Is(err, os.ErrExist) {
			return cfg, raw, credentials, fmt.Sprintf("configuration backup failed: %v", err)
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
