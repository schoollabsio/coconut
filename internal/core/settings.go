package core

import (
	"crypto/sha256"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/jschool/coconut/internal/piadapter"
	"github.com/jschool/coconut/internal/protocol"
)

// ConfigDir resolves the app config directory. COCONUT_CONFIG_DIR
// overrides (dev/tests); otherwise os.UserConfigDir()/coconut.
func ConfigDir() (string, error) {
	if dir := os.Getenv("COCONUT_CONFIG_DIR"); dir != "" {
		return dir, nil
	}
	base, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "coconut"), nil
}

// ---------------------------------------------------------------------------
// Per-agent env file location (issue #213)
// ---------------------------------------------------------------------------

// AgentEnvFile returns the app-managed per-agent env file inside the app
// config dir, keyed by workspace + agent slug:
//
//	<configDir>/agents/<workspaceKey>/<slugKey>/env
//
// Both key components are a sanitized rendering plus a hash of the original
// (workspace path / slug), so distinct workspaces and distinct slugs never
// collide onto the same directory even when their sanitized spellings are
// identical (e.g. "my agent" vs "my-agent" → my-agent-<hash>).
//
// The env file must NEVER live inside the (potentially untrusted) workspace:
// a hostile repository could commit one there, and the run tool applies it to
// whitelisted commands that never show an approval dialog (#213). The path is
// deterministic — the same workspace + slug always map to the same file — and
// fails closed: an empty config dir, an unresolvable workspace path, or an
// empty slug yields an error and NO path (callers then omit the env entirely).
func AgentEnvFile(configDir, workspace, slug string) (string, error) {
	if configDir == "" {
		return "", fmt.Errorf("agent env: no config dir")
	}
	if slug == "" {
		return "", fmt.Errorf("agent env: empty agent slug")
	}
	abs, err := filepath.Abs(workspace)
	if err != nil {
		return "", fmt.Errorf("agent env: workspace path: %w", err)
	}
	key := workspaceEnvKey(abs)
	// slugEnvKey never returns "" (sanitized names collapse to "workspace"),
	// so the slug always yields a usable path component.
	name := slugEnvKey(slug)
	return filepath.Join(configDir, "agents", key, name, "env"), nil
}

// workspaceEnvKey builds the per-workspace directory name: a filesystem-safe
// basename plus a hash of the cleaned absolute path, so two workspaces with
// the same directory name never share an env file.
//
// The hash covers the EXACT cleaned path — no case folding. On case-sensitive
// filesystems, folding would let two genuinely distinct workspaces
// (/tmp/Foo/project and /tmp/foo/project) share one env file, reintroducing
// cross-workspace env leakage. Exact-path hashing keeps the key injective over
// the path string, so distinct workspaces can never collide.
func workspaceEnvKey(absWorkspace string) string {
	base := sanitizeEnvKeyComponent(filepath.Base(absWorkspace))
	if base == "" {
		base = "workspace"
	}
	sum := sha256.Sum256([]byte(filepath.Clean(absWorkspace)))
	return fmt.Sprintf("%s-%x", base, sum[:6])
}

// slugEnvKey builds the per-agent directory name the same way the workspace
// key does: a filesystem-safe rendering of the slug plus a hash of the raw
// slug, so slugs whose sanitized spellings collide ("my agent" and "my-agent"
// both render as "my-agent") still get distinct env files — no cross-agent
// env leakage through a shared file.
func slugEnvKey(slug string) string {
	sum := sha256.Sum256([]byte(slug))
	return fmt.Sprintf("%s-%x", sanitizeEnvKeyComponent(slug), sum[:6])
}

// sanitizeEnvKeyComponent maps a path component to a safe directory/file
// name: only [A-Za-z0-9._-] survive, everything else becomes "-". Degenerate
// results (".", "..", dot-only names) collapse to "workspace".
func sanitizeEnvKeyComponent(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_', r == '.':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	out := b.String()
	if out == "" || strings.Trim(out, ".") == "" {
		return "workspace"
	}
	return out
}

// DefaultBashWhitelist mirrors the extension's read-only defaults; the
// default settings template includes these as the baseline.
var DefaultBashWhitelist = []string{
	"ls", "grep", "find", "cat", "head", "tail", "pwd", "wc",
	"file", "stat", "which", "echo",
	"git status", "git diff", "git log", "git show", "git branch",
}

// ---------------------------------------------------------------------------
// settings.yaml — private backend persistence with legacy YAML migration
// ---------------------------------------------------------------------------

// Settings is the parsed shape of settings.yaml. Provider endpoint
// configuration (baseUrl, headers, api, apiKey, authHeader, models) is
// translated into pi's models.json for the isolated sidecar config dir; a
// top-level APIKey for a built-in provider is injected via env instead.
type Settings struct {
	Provider      string                      `yaml:"provider"`
	Model         string                      `yaml:"model,omitempty"`
	APIKey        string                      `yaml:"apiKey,omitempty"`
	BashWhitelist []string                    `yaml:"bashWhitelist"`
	Providers     map[string]ProviderSettings `yaml:"providers,omitempty"`
}

// ProviderSettings maps onto a pi models.json provider entry. Unknown keys
// are captured in Extra and passed through to models.json untouched, so
// advanced pi fields (oauth, compat, modelOverrides, …) stay available.
type ProviderSettings struct {
	Name       string            `yaml:"name,omitempty"`
	BaseURL    string            `yaml:"baseUrl,omitempty"`
	API        string            `yaml:"api,omitempty"`
	APIKey     string            `yaml:"apiKey,omitempty"`
	AuthHeader *bool             `yaml:"authHeader,omitempty"`
	Headers    map[string]string `yaml:"headers,omitempty"`
	Models     []map[string]any  `yaml:"models,omitempty"`
	Extra      map[string]any    `yaml:",inline"`
}

// knownAPIs mirrors pi-ai's KnownApi type. Validated strictly because
// coconut launches pi with --no-extensions, so only built-in APIs can work.
var knownAPIs = map[string]bool{
	"openai-completions":      true,
	"openai-responses":        true,
	"azure-openai-responses":  true,
	"openai-codex-responses":  true,
	"anthropic-messages":      true,
	"mistral-conversations":   true,
	"bedrock-converse-stream": true,
	"google-generative-ai":    true,
	"google-vertex":           true,
	"pi-messages":             true,
}

func knownAPIList() []string {
	out := make([]string, 0, len(knownAPIs))
	for a := range knownAPIs {
		out = append(out, a)
	}
	sort.Strings(out)
	return out
}

func isKnownProvider(id string) bool {
	_, known := piadapter.ProviderEnvVars(id)
	return known
}

// Validate checks semantic correctness beyond YAML syntax. Errors block
// saving; warnings are shown but do not block. env is the environment
// lookup for credential checks (os.LookupEnv in prod).
func (s *Settings) Validate(env func(string) (string, bool)) []protocol.ConfigProblem {
	var out []protocol.ConfigProblem
	prob := func(sev, format string, args ...any) {
		out = append(out, protocol.ConfigProblem{Severity: sev, Message: fmt.Sprintf(format, args...)})
	}

	s.Provider = strings.TrimSpace(s.Provider)
	if s.Provider == "" {
		prob("error", "provider: required (a built-in like anthropic/openai, or a name defined under providers:)")
	} else if !isKnownProvider(s.Provider) {
		if _, defined := s.Providers[s.Provider]; !defined {
			prob("error", "provider %q: not a built-in pi provider and not defined under providers:", s.Provider)
		}
	}

	if s.Model != "" {
		if strings.ContainsAny(s.Model, "\n\r") {
			prob("error", "model: must be a single-line pattern")
		} else if i := strings.Index(s.Model, "/"); i > 0 && s.Provider != "openrouter" {
			// Custom-defined providers (under providers:) may have model IDs
			// whose upstream vendor prefix (e.g. ggml-org/) isn't a pi provider.
			if _, custom := s.Providers[s.Provider]; !custom {
				// OpenRouter model IDs conventionally include their upstream vendor,
				// e.g. "qwen/qwen3.8-max". With OpenRouter selected, that slash
				// belongs to the raw model ID rather than denoting a pi provider/model
				// reference. Pi resolves these IDs against OpenRouter's catalog.
				if prefix := s.Model[:i]; !isKnownProvider(prefix) {
					if _, defined := s.Providers[prefix]; !defined {
						prob("error", "model %q: unknown provider prefix %q", s.Model, prefix)
					}
				}
			}
		}
	}

	for i, w := range s.BashWhitelist {
		if strings.TrimSpace(w) == "" {
			prob("error", "bashWhitelist[%d]: empty entry", i)
		}
	}

	ids := make([]string, 0, len(s.Providers))
	for id := range s.Providers {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		p := s.Providers[id]
		custom := !isKnownProvider(id)

		if p.BaseURL != "" {
			u, err := url.Parse(p.BaseURL)
			if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
				prob("error", "providers.%s.baseUrl: %q is not a valid http(s) URL", id, p.BaseURL)
			}
		}
		if p.API != "" && !knownAPIs[p.API] {
			prob("error", "providers.%s.api: %q is not a pi api (valid: %s)", id, p.API, strings.Join(knownAPIList(), ", "))
		}
		for k := range p.Headers {
			if strings.TrimSpace(k) == "" {
				prob("error", "providers.%s.headers: empty header name", id)
			}
		}
		for i, m := range p.Models {
			mid, ok := m["id"].(string)
			if !ok || strings.TrimSpace(mid) == "" {
				prob("error", "providers.%s.models[%d]: missing model id", id, i)
			}
		}
		if custom {
			if p.BaseURL == "" {
				prob("error", "providers.%s: baseUrl is required for a custom provider", id)
			}
			if p.API == "" {
				prob("error", "providers.%s: api is required for a custom provider (e.g. openai-completions)", id)
			}
			if len(p.Models) == 0 {
				// Issue #105 decision (a): a freshly added custom provider may
				// legitimately hold zero models until discovery runs — warn
				// instead of blocking the save; models are still required
				// before the provider can actually be used.
				if p.BaseURL != "" && p.API != "" {
					prob("warning", "providers.%s: no models: entries yet — run discovery or add models manually before using this provider", id)
				} else {
					prob("error", "providers.%s: custom providers need at least one models: entry (e.g. - id: my-model)", id)
				}
			}
		}
		for k := range p.Extra {
			prob("warning", "providers.%s: unknown key %q (pi-specific field; preserved on save, not editable in the structured form)", id, k)
		}
	}

	// Reasoning warning: a model declared in a custom providers: entry without
	// reasoning: true has reasoning disabled in the structured per-model checkbox,
	// so the live dropdown offers only "off".
	if s.Provider != "" && s.Model != "" {
		if provider, modelId, _, ok := resolveModelSwitch(s.Model, s.Provider); ok {
			if p, found := s.Providers[provider]; found {
				for _, m := range p.Models {
					mid, _ := m["id"].(string)
					if strings.TrimSpace(mid) != modelId {
						continue
					}
					if reasoning, _ := m["reasoning"].(bool); !reasoning {
						prob("warning", "providers.%s: model %q declares no reasoning: true — thinking levels will be limited to off", provider, modelId)
					}
					break
				}
			}
		}
	}

	// Credential visibility check (warning only — a proxy may need no key,
	// and OAuth/ambient setups are beyond our inspection).
	if s.Provider != "" {
		if p, overridden := s.Providers[s.Provider]; overridden {
			if p.APIKey == "" && s.APIKey == "" {
				prob("warning", "provider %q: no apiKey in legacy settings (a saved structured credential may still be available)", s.Provider)
			}
		} else if s.APIKey == "" {
			if names, known := piadapter.ProviderEnvVars(s.Provider); known {
				if names == nil {
					prob("warning", "provider %q uses ambient cloud credentials; make sure they exist in your shell", s.Provider)
				} else {
					found := false
					for _, n := range names {
						if v, ok := env(n); ok && v != "" {
							found = true
							break
						}
					}
					if !found {
						prob("warning", "provider %q: no credential configured — sign in via Settings → Provider, or export %s", s.Provider, names[len(names)-1])
					}
				}
			}
		}
	}

	// Deprecation: a top-level apiKey for a BUILT-IN provider should live in
	// pi's credential store (auth.json), not this file. It still works (env
	// injection), and Coconut best-effort copies it during migration. Custom
	// provider keys move to the backend custom-credentials.json store.
	if s.APIKey != "" && s.Provider != "" && isKnownProvider(s.Provider) {
		prob("warning", "apiKey for built-in provider %q is deprecated — Coconut will copy it to the credential store (auth.json); use Settings → Provider for credentials going forward", s.Provider)
	}
	return out
}

// EnsureBashWhitelist inserts missing prefixes (e.g. from
// COCONUT_BASH_WHITELIST) into the in-memory config only.
func (s *Settings) EnsureBashWhitelist(prefixes ...string) {
	seen := map[string]bool{}
	for _, p := range s.BashWhitelist {
		seen[p] = true
	}
	for _, p := range prefixes {
		if !seen[p] {
			s.BashWhitelist = append(s.BashWhitelist, p)
			seen[p] = true
		}
	}
}
