package core

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

// prepareSidecarConfig materializes the sidecar's isolated config dir from
// settings.yaml: provider endpoint definitions go to models.json.
// (The API key for built-in providers travels via env, not a file.)
func prepareSidecarConfigWithCredentials(configDir string, cfg Settings, credentials map[string]customCredential) error {
	return prepareSidecarConfig(configDir, withCustomCredentials(cfg, credentials))
}

func prepareSidecarConfig(configDir string, cfg Settings) error {
	dir := filepath.Join(configDir, "agent")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("sidecar config: mkdir: %w", err)
	}
	return writeModelsJSON(dir, cfg)
}

// writeModelsJSON translates Settings.Providers into pi's models.json.
// The top-level apiKey feeds the selected provider's entry when that entry
// has no key of its own. Unknown YAML keys (ProviderSettings.Extra) pass
// through untouched. Stale files from a previous configuration are removed.
func writeModelsJSON(dir string, cfg Settings) error {
	path := filepath.Join(dir, "models.json")
	if len(cfg.Providers) == 0 {
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return fmt.Errorf("sidecar config: remove stale models.json: %w", err)
		}
		return nil
	}

	providers := make(map[string]map[string]any, len(cfg.Providers))
	for id, p := range cfg.Providers {
		m := make(map[string]any, len(p.Extra)+6)
		for k, v := range p.Extra {
			m[k] = v
		}
		if p.Name != "" {
			m["name"] = p.Name
		}
		if p.BaseURL != "" {
			m["baseUrl"] = p.BaseURL
		}
		if p.API != "" {
			m["api"] = p.API
		}
		key := p.APIKey
		if key == "" && id == cfg.Provider {
			key = cfg.APIKey
		}
		if key != "" {
			m["apiKey"] = key
		}
		if p.AuthHeader != nil {
			m["authHeader"] = *p.AuthHeader
		}
		if len(p.Headers) > 0 {
			m["headers"] = p.Headers
		}
		if len(p.Models) > 0 {
			m["models"] = p.Models
		}
		providers[id] = m
	}

	data, err := json.MarshalIndent(map[string]any{"providers": providers}, "", "  ")
	if err != nil {
		return fmt.Errorf("sidecar config: marshal models.json: %w", err)
	}
	// Skip if identical: multiple engines (windows) share this file and
	// each sidecar boot materializes it — rewriting identical bytes is
	// churn, and a concurrent reader could otherwise catch a torn write.
	if existing, err := os.ReadFile(path); err == nil && bytes.Equal(existing, data) {
		if err := os.Chmod(path, 0o600); err != nil {
			return fmt.Errorf("sidecar config: chmod models.json: %w", err)
		}
		return nil
	}
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return fmt.Errorf("sidecar config: write models.json: %w", err)
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("sidecar config: chmod models.json temp file: %w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("sidecar config: rename models.json: %w", err)
	}
	return nil
}
