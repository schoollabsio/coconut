package core

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/jschool/coconut/internal/protocol"
	"gopkg.in/yaml.v3"
)

func (e *Engine) cmdConfigurationGet(cmd protocol.Command, respond chan []byte) {
	respond <- respondOK(cmd, e.state.configurationPayload())
}

func (e *Engine) cmdConfigurationSelect(cmd protocol.Command, respond chan []byte) {
	var p protocol.ConfigurationSelectPayload
	if err := json.Unmarshal(cmd.Payload, &p); err != nil || strings.TrimSpace(p.Provider) == "" {
		respond <- respondErr(cmd, "bad_payload", "configuration.select needs {provider, model}")
		return
	}
	cfg := e.state.settings
	cfg.Provider = strings.TrimSpace(p.Provider)
	cfg.Model = strings.TrimSpace(p.Model)
	e.persistConfiguration(cmd, respond, cfg)
}

func (e *Engine) cmdConfigurationWhitelistSave(cmd protocol.Command, respond chan []byte) {
	var p protocol.ConfigurationWhitelistSavePayload
	if err := json.Unmarshal(cmd.Payload, &p); err != nil || p.Entries == nil {
		respond <- respondErr(cmd, "bad_payload", "configuration.whitelist.save needs {entries}")
		return
	}
	cfg := e.state.settings
	cfg.BashWhitelist = append([]string(nil), p.Entries...)
	e.persistConfiguration(cmd, respond, cfg)
}

func configurationYAML(cfg Settings) (string, []protocol.ConfigProblem, error) {
	data, err := yaml.Marshal(cfg)
	if err != nil {
		return "", nil, fmt.Errorf("encode configuration: %w", err)
	}
	_, problems := parseSettingsYAML(string(data))
	return string(data), problems, nil
}

func configurationValidationResponse(cmd protocol.Command, problems []protocol.ConfigProblem) []byte {
	b, _ := json.Marshal(protocol.CommandResponse{
		Type:      "command_response",
		CommandID: cmd.ID,
		OK:        false,
		Payload:   protocol.SettingsValidateResult{Valid: false, Problems: problems},
		Error:     &protocol.ErrorInfo{Code: "validation_failed", Message: "configuration validation failed"},
	})
	return b
}

// persistConfiguration is the shared backend write path for every structured
// settings screen. Raw YAML never crosses the protocol boundary.
func (e *Engine) rejectConfigurationMigration(cmd protocol.Command, respond chan []byte) bool {
	if e.state.configurationWarning == "" {
		return false
	}
	respond <- respondErr(cmd, "configuration_migration_required", e.state.configurationWarning)
	return true
}
func (e *Engine) persistConfiguration(cmd protocol.Command, respond chan []byte, cfg Settings, forceRestart ...bool) bool {
	if e.rejectConfigurationMigration(cmd, respond) {
		return false
	}
	if runInFlight(e.state.agentStatus) {
		respond <- respondErr(cmd, "agent_busy", "agent is running — wait for it to finish, then save settings")
		return false
	}
	previous, _ := loadSettingsYAML(e.cfg.ConfigDir)
	raw, problems, err := configurationYAML(cfg)
	if err != nil {
		respond <- respondErr(cmd, "validation_failed", err.Error())
		return false
	}
	if HasErrors(problems) {
		respond <- configurationValidationResponse(cmd, problems)
		return false
	}
	cfg, _, err = saveSettingsYAML(e.cfg.ConfigDir, raw)
	if err != nil {
		respond <- respondErr(cmd, "persist_failed", err.Error())
		return false
	}
	e.state.settings = cfg
	e.state.settingsRaw = raw
	e.emitEvent(protocol.EvSettingsChanged, e.state.configurationPayload(), cmd.ID)
	e.migrateYAMLApiKeyLocked(cfg)
	if err := prepareSidecarConfigWithCredentials(e.cfg.ConfigDir, cfg, e.state.customCredentials); err != nil {
		e.notify("warning", "models.json materialization failed: "+err.Error())
	}
	if len(forceRestart) == 0 || !forceRestart[0] {
		if e.tryApplyModelSwitch(cmd, respond, previous, cfg) {
			return true
		}
	}
	e.restartForSettingsSave(cmd, respond)
	return true
}

// formOwnedModelFields are the only per-model keys the structured form edits.
// Everything else in a saved model map (pi-specific metadata the form does not
// expose) must round-trip untouched.
var formOwnedModelFields = map[string]bool{"id": true, "name": true, "contextWindow": true, "reasoning": true}

// customProviderModels rebuilds the provider's models list from form input,
// merging each entry into the model map already saved for that id so unknown
// per-model metadata survives an otherwise unrelated save instead of being
// silently deleted.
func customProviderModels(inputs []protocol.CustomProviderModelInput, existing []map[string]any) ([]map[string]any, error) {
	byID := make(map[string]map[string]any, len(existing))
	for _, model := range existing {
		if model == nil {
			continue
		}
		if id, ok := model["id"].(string); ok {
			if id = strings.TrimSpace(id); id != "" {
				byID[id] = model
			}
		}
	}
	models := make([]map[string]any, 0, len(inputs))
	for i, input := range inputs {
		modelID := strings.TrimSpace(input.ID)
		if modelID == "" {
			return nil, fmt.Errorf("model %d: id is required", i+1)
		}
		model := make(map[string]any, len(byID[modelID])+4)
		for name, value := range byID[modelID] {
			if formOwnedModelFields[name] {
				continue
			}
			model[name] = value
		}
		model["id"] = modelID
		reasoning := true
		if input.Reasoning != nil {
			reasoning = *input.Reasoning
		}
		model["reasoning"] = reasoning
		if input.Name != "" {
			model["name"] = input.Name
		}
		if input.ContextWindow != 0 {
			model["contextWindow"] = input.ContextWindow
		}
		models = append(models, model)
	}
	return models, nil
}

func (e *Engine) cmdCustomProviderSave(cmd protocol.Command, respond chan []byte) {
	if e.rejectConfigurationMigration(cmd, respond) {
		return
	}
	var p protocol.CustomProviderSavePayload
	if err := json.Unmarshal(cmd.Payload, &p); err != nil {
		respond <- respondErr(cmd, "bad_payload", "custom_provider.save has an invalid payload")
		return
	}
	id := strings.TrimSpace(p.ID)
	originalID := strings.TrimSpace(p.OriginalID)
	if id == "" || Slugify(id) != id || isKnownProvider(id) {
		respond <- respondErr(cmd, "bad_payload", "custom provider id must be a non-built-in slug")
		return
	}
	if originalID != "" && originalID != id {
		if _, exists := e.state.settings.Providers[id]; exists {
			respond <- respondErr(cmd, "provider_exists", "a custom provider with that id already exists")
			return
		}
	}
	provider, exists := e.state.settings.Providers[originalID]
	if originalID == "" {
		if _, exists := e.state.settings.Providers[id]; exists {
			respond <- respondErr(cmd, "provider_exists", "a custom provider with that id already exists")
			return
		}
		provider = ProviderSettings{}
	} else if !exists {
		respond <- respondErr(cmd, "provider_not_found", "custom provider not found: "+originalID)
		return
	}

	provider.Name = strings.TrimSpace(p.Name)
	provider.BaseURL = strings.TrimSpace(p.BaseURL)
	provider.API = strings.TrimSpace(p.API)
	if p.AuthHeader != nil {
		provider.AuthHeader = p.AuthHeader
	}
	legacyAPIKey := provider.APIKey
	provider.APIKey = ""
	// Provider-level keys the form does not edit (pi-specific metadata such as
	// contextWindow or modelOverrides) round-trip untouched, exactly like the
	// unknown per-model fields below.
	provider.Extra = passthroughProviderFields(provider.Extra)
	models, modelErr := customProviderModels(p.Models, provider.Models)
	if modelErr != nil {
		respond <- respondErr(cmd, "bad_payload", modelErr.Error())
		return
	}
	provider.Models = models
	existingHeaders := provider.Headers
	headers := map[string]string{}
	for name, value := range p.Headers {
		if sensitiveHeader(name) {
			continue
		}
		headers[name] = value
	}
	provider.Headers = headers

	credential := cloneCustomCredential(e.state.customCredentials[originalID])
	for name, value := range existingHeaders {
		if sensitiveHeader(name) && credential.Headers[name] == "" {
			credential.Headers[name] = value
		}
	}
	for name, value := range p.Headers {
		if sensitiveHeader(name) {
			credential.Headers[name] = value
		}
	}
	if legacyAPIKey != "" && credential.APIKey == "" {
		credential.APIKey = legacyAPIKey
	}
	if p.ClearAPIKey {
		credential.APIKey = ""
	} else if p.APIKey != "" {
		credential.APIKey = p.APIKey
	}

	providers := make(map[string]ProviderSettings, len(e.state.settings.Providers)+1)
	for existingID, existing := range e.state.settings.Providers {
		if existingID != originalID {
			providers[existingID] = existing
		}
	}
	providers[id] = provider
	cfg := e.state.settings
	cfg.Providers = providers
	if originalID != "" && cfg.Provider == originalID {
		cfg.Provider = id
	}
	_, problems, err := configurationYAML(cfg)
	if err != nil || HasErrors(problems) {
		if err != nil {
			respond <- respondErr(cmd, "validation_failed", err.Error())
		} else {
			respond <- configurationValidationResponse(cmd, problems)
		}
		return
	}
	if runInFlight(e.state.agentStatus) {
		respond <- respondErr(cmd, "agent_busy", "agent is running — wait for it to finish, then save settings")
		return
	}
	previousCredentials := e.state.customCredentials
	credentials := make(map[string]customCredential, len(e.state.customCredentials)+1)
	for existingID, existing := range e.state.customCredentials {
		if existingID != originalID {
			credentials[existingID] = existing
		}
	}
	credentials[id] = credential
	if err := saveCustomCredentials(e.cfg.ConfigDir, credentials); err != nil {
		respond <- respondErr(cmd, "credential_save_failed", err.Error())
		return
	}
	e.state.customCredentials = credentials
	if !e.persistConfiguration(cmd, respond, cfg, true) {
		e.state.customCredentials = previousCredentials
		if err := saveCustomCredentials(e.cfg.ConfigDir, previousCredentials); err != nil {
			e.notify("error", "credential rollback failed: "+err.Error())
		}
	}
}

// replacementProvider chooses a valid active configuration after an active
// custom provider is removed. Prefer another configured provider; otherwise
// use the same built-in default as a fresh settings file.
func replacementProvider(providers map[string]ProviderSettings) (string, string) {
	ids := make([]string, 0, len(providers))
	for id := range providers {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	if len(ids) == 0 {
		return "anthropic", ""
	}
	id := ids[0]
	model := ""
	if models := providers[id].Models; len(models) > 0 {
		if modelID, ok := models[0]["id"].(string); ok {
			model = strings.TrimSpace(modelID)
		}
	}
	return id, model
}
func (e *Engine) cmdCustomProviderRemove(cmd protocol.Command, respond chan []byte) {
	if e.rejectConfigurationMigration(cmd, respond) {
		return
	}
	var p protocol.CustomProviderRemovePayload
	if err := json.Unmarshal(cmd.Payload, &p); err != nil || p.ID == "" {
		respond <- respondErr(cmd, "bad_payload", "custom_provider.remove needs {id}")
		return
	}
	if _, exists := e.state.settings.Providers[p.ID]; !exists {
		respond <- respondErr(cmd, "provider_not_found", "custom provider not found: "+p.ID)
		return
	}
	if runInFlight(e.state.agentStatus) {
		respond <- respondErr(cmd, "agent_busy", "agent is running — wait for it to finish, then save settings")
		return
	}
	providers := make(map[string]ProviderSettings, len(e.state.settings.Providers)-1)
	for id, provider := range e.state.settings.Providers {
		if id != p.ID {
			providers[id] = provider
		}
	}
	previousCredentials := e.state.customCredentials
	credentials := make(map[string]customCredential, len(e.state.customCredentials))
	for id, credential := range e.state.customCredentials {
		if id != p.ID {
			credentials[id] = credential
		}
	}
	if err := saveCustomCredentials(e.cfg.ConfigDir, credentials); err != nil {
		respond <- respondErr(cmd, "credential_save_failed", err.Error())
		return
	}
	cfg := e.state.settings
	cfg.Providers = providers
	if cfg.Provider == p.ID {
		cfg.Provider, cfg.Model = replacementProvider(providers)
	}
	e.state.customCredentials = credentials
	if !e.persistConfiguration(cmd, respond, cfg) {
		e.state.customCredentials = previousCredentials
		if err := saveCustomCredentials(e.cfg.ConfigDir, previousCredentials); err != nil {
			e.notify("error", "credential rollback failed: "+err.Error())
		}
	}
}

// cmdCustomProviderDiscover starts HTTP work off the actor. Saved credentials
// are copied into the private request payload here, but only while the request
// still targets the endpoint and API they were saved for; only model ids return.
func (e *Engine) cmdCustomProviderDiscover(cmd protocol.Command, respond chan []byte) {
	var p protocol.CustomProviderDiscoverPayload
	if err := json.Unmarshal(cmd.Payload, &p); err != nil {
		respond <- respondErr(cmd, "bad_payload", "custom_provider.discover_models has an invalid payload")
		return
	}
	if p.ProviderID != "" {
		provider, ok := e.state.settings.Providers[p.ProviderID]
		if !ok {
			respond <- respondErr(cmd, "provider_not_found", "custom provider not found: "+p.ProviderID)
			return
		}
		// Saved credentials may only travel to the endpoint and API they were
		// saved for. An edited form that names a different endpoint or API —
		// for example, the URL changed while editing a provider — is a new
		// destination: the saved API key and sensitive header values stay home,
		// and the request only carries credentials the caller supplies
		// explicitly.
		explicitBase := strings.TrimSpace(p.BaseURL)
		explicitAPI := strings.TrimSpace(p.API)
		savedBase, savedBaseErr := modelsEndpoint(provider.BaseURL)
		requestedBase, requestedBaseErr := modelsEndpoint(p.BaseURL)
		credentialBound := (explicitBase == "" || (savedBaseErr == nil && requestedBaseErr == nil && savedBase == requestedBase)) &&
			(explicitAPI == "" || strings.TrimSpace(provider.API) == explicitAPI)
		if p.BaseURL == "" {
			p.BaseURL = provider.BaseURL
		}
		if p.API == "" {
			p.API = provider.API
		}
		if p.AuthHeader == nil {
			p.AuthHeader = provider.AuthHeader
		}
		headers := map[string]string{}
		for name, value := range provider.Headers {
			if sensitiveHeader(name) && !credentialBound {
				continue
			}
			headers[name] = value
		}
		for name, value := range p.Headers {
			headers[name] = value
		}
		if credentialBound {
			credential := e.state.customCredentials[p.ProviderID]
			if p.APIKey == "" {
				p.APIKey = credential.APIKey
			}
			for name, value := range credential.Headers {
				headers[name] = value
			}
		}
		p.Headers = headers
	}
	client := e.cfg.HTTPClient
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), discoveryTimeout+5*time.Second)
		defer cancel()
		models, err := discoverModels(ctx, p, client)
		if err != nil {
			respond <- respondErr(cmd, "discover_failed", err.Error())
			return
		}
		respond <- respondOK(cmd, protocol.CustomProviderDiscoverResult{Models: models})
	}()
}
