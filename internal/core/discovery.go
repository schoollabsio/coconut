package core

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Automatic model discovery for custom providers (issue #105)
// ---------------------------------------------------------------------------

// discoverableAPIs are the pi API formats whose endpoints speak the
// OpenAI-style `GET {baseUrl}/models` listing. Everything else (e.g.
// anthropic-messages, whose /v1/models shape is experimental and
// endpoint-specific) falls back to manual model entry.
var discoverableAPIs = map[string]bool{
	"openai-completions": true,
	"openai-responses":   true,
}

// IsDiscoverableAPI reports whether models can be auto-discovered for a pi
// API format.
func IsDiscoverableAPI(api string) bool { return discoverableAPIs[api] }

// discoveryTimeout bounds the models listing request.
const discoveryTimeout = 15 * time.Second

// discoveryClient is the injectable HTTP seam for model discovery
// (issue #194): the HTTP client used by discoverModels comes from the
// caller — typically EngineConfig.HTTPClient — instead of being
// constructed inline. A nil client falls back to the historical
// default: &http.Client{Timeout: discoveryTimeout}.
func discoveryClient(injected *http.Client) *http.Client {
	if injected != nil {
		return injected
	}
	return &http.Client{Timeout: discoveryTimeout}
}

// discoverModels fetches the model ids an OpenAI-compatible endpoint
// exposes: `GET {baseUrl}/models` with an optional bearer token. The
// response is expected in the OpenAI shape `{"data": [{"id": ...}]}`; a
// bare array is also accepted for compatibility with simpler servers.
// Discovered models carry reasoning:false — thinking stays limited to off
// until the model is hand-edited in the Advanced pane.
// The bearer token is sent unless the payload's AuthHeader is explicitly
// false — mirroring the sidecar, which honors authHeader:false by omitting
// the Authorization header when materializing models.json (a provider that
// deliberately disables the header must not get one during discovery).
// The HTTP client is injected (see discoveryClient): nil selects the
// default 15s-timeout client, tests may inject a stub transport.
func discoverModels(ctx context.Context, p protocol.CustomProviderDiscoverPayload, client *http.Client) ([]protocol.AuthModel, error) {
	if !discoverableAPIs[p.API] {
		return nil, fmt.Errorf("api %q does not support automatic discovery — add models manually", p.API)
	}
	endpoint, err := modelsEndpoint(p.BaseURL)
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("discovery: build request: %w", err)
	}
	if p.APIKey != "" && (p.AuthHeader == nil || *p.AuthHeader) {
		req.Header.Set("Authorization", "Bearer "+p.APIKey)
	}
	for k, v := range p.Headers {
		req.Header.Set(k, v)
	}

	resp, err := discoveryClient(client).Do(req)
	if err != nil {
		return nil, fmt.Errorf("discovery: GET %s: %w", endpoint, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("discovery: GET %s returned %s: %s", endpoint, resp.Status, strings.TrimSpace(string(body)))
	}

	var body []byte
	if body, err = io.ReadAll(io.LimitReader(resp.Body, 8<<20)); err != nil {
		return nil, fmt.Errorf("discovery: read response: %w", err)
	}
	ids, err := parseModelList(body)
	if err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return nil, fmt.Errorf("discovery: %s listed no models", endpoint)
	}

	models := make([]protocol.AuthModel, 0, len(ids))
	for _, id := range ids {
		models = append(models, protocol.AuthModel{ID: id, Name: id, Provider: "", Reasoning: false})
	}
	return models, nil
}

// modelsEndpoint joins the provider's base URL with /models, tolerating a
// trailing slash and an existing /models suffix.
func modelsEndpoint(baseURL string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("discovery: %q is not a valid http(s) base URL", baseURL)
	}
	base := strings.TrimRight(u.String(), "/")
	if strings.HasSuffix(base, "/models") {
		return base, nil
	}
	return base + "/models", nil
}

// parseModelList extracts model ids from an OpenAI-style listing
// ({"data":[{"id":...}]}) or a bare array ([{"id":...}]). Ids are
// de-duplicated and sorted for a stable UI order.
func parseModelList(body []byte) ([]string, error) {
	var wrapped struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &wrapped); err == nil && wrapped.Data != nil {
		ids := make([]string, 0, len(wrapped.Data))
		for _, m := range wrapped.Data {
			ids = append(ids, m.ID)
		}
		return dedupeSortedIDsSlice(ids), nil
	}
	var bare []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(body, &bare); err != nil {
		return nil, fmt.Errorf("discovery: unrecognized models response: %s", truncate(string(body), 200))
	}
	ids := make([]string, 0, len(bare))
	for _, m := range bare {
		ids = append(ids, m.ID)
	}
	return dedupeSortedIDsSlice(ids), nil
}

func dedupeSortedIDsSlice(ids []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
