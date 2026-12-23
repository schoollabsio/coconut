package piadapter

import (
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/jschool/coconut/internal/bundled"
	"github.com/jschool/coconut/internal/jsonlclient"
)

// LaunchSpec captures everything needed to start the sidecar for a
// workspace. Built by BuildLaunchSpec from app settings.
type LaunchSpec struct {
	Binary string
	Args   []string
	Env    []string // merged over os.Environ
	Dir    string   // workspace cwd
}

// SidecarSettings is the subset of app settings that shapes the launch.
type SidecarSettings struct {
	Provider      string   // e.g. "anthropic"; empty = pi default
	Model         string   // optional model pattern/ID
	APIKey        string   // provider key; injected via env
	APIKeyEnv     []string // env var names for the key; empty = use convention
	BashWhitelist []string // extra prefixes for COCONUT_BASH_WHITELIST
	// AgentEnvFile is the app-managed per-agent env file (COCONUT_AGENT_ENV).
	// Issue #213: it lives in the app config dir, keyed by workspace + agent
	// slug — never inside the (untrusted) workspace — and its content is only
	// applied to run commands after the user approves it via the extension's
	// approval-gated set_agent_env channel. Must be absolute; a relative or
	// empty value is passed as EMPTY here (fail closed) so the extension
	// never sees a workspace-resolvable env path — and the explicit empty
	// override blocks any ambient COCONUT_AGENT_ENV from leaking through
	// MergedEnv.
	AgentEnvFile string
	// SystemPromptFile is the agent's custom system prompt file, read by the
	// extension's before_agent_start hook on every prompt.
	SystemPromptFile string
	SessionName      string
}

// ResolveBinary picks the sidecar binary: the bundled coconut-pi next to
// our executable (packaged builds), the repo's build/sidecar payload
// (dev apps — walked up from the executable, so .app bundles in any bin
// directory work), else "pi" from PATH (development fallback).
func ResolveBinary(selfPath string) string {
	if selfPath != "" {
		if p := bundled.FindBundledAsset(selfPath, "coconut-pi", []string{"build", "sidecar", "coconut-pi"}); p != "" {
			return p
		}
	}
	return "pi" // PATH fallback
}

// ResolveExtensionPath locates pi-extension/coconut.ts, anchored on
// selfPath (typically the app's own executable path):
//  1. COCONUT_EXTENSION env override
//  2. next to the resolved sidecar binary (packaged builds): when
//     ResolveBinary finds a bundled coconut-pi, coconut-extension.ts
//     beside that binary wins over the walk-up
//  3. walking up from the executable — covers build/bin/coconut and
//     bin/<name>.dev.app/Contents/MacOS/coconut alike
//
// Extracted verbatim from the root package's resolveExtensionPath so
// the branch logic is unit-testable in a package CI builds and tests
// (the root package needs wails native deps + the frontend/dist embed).
func ResolveExtensionPath(selfPath string) string {
	if p := os.Getenv("COCONUT_EXTENSION"); p != "" {
		return p
	}
	if bin := ResolveBinary(selfPath); bin != "pi" {
		p := filepath.Join(filepath.Dir(bin), "coconut-extension.ts")
		if bundled.RegularFile(p) {
			return p
		}
	}
	if selfPath != "" {
		if got := bundled.FindBundledAsset(selfPath, "", []string{"pi-extension", "coconut.ts"}); got != "" {
			return got
		}
	}
	return "coconut.ts" // last resort; pi will error visibly
}

// BuildLaunchSpec assembles the sidecar invocation:
//
//	pi --mode rpc --no-extensions -e <extension> \
//	   --tools read,run,grep,find,ls,propose_edit,show_content,set_agent_env \
//	   [--provider P --model M] --session-dir <dir> [--name N]
//
// env: PI_CODING_AGENT_DIR (isolated config), provider API key,
// COCONUT_BASH_WHITELIST, COCONUT_AGENT_ENV (app-managed env file in the
// config dir — see SidecarSettings.AgentEnvFile), COCONUT_SYSTEM_PROMPT_FILE,
// PI_SKIP_VERSION_CHECK=1.
func BuildLaunchSpec(s SidecarSettings, workspace, agentDir, sessionDir, extensionPath, binary string) LaunchSpec {
	args := []string{
		"--mode", "rpc",
		"--no-extensions",
		"-e", extensionPath,
		"--tools", "read,run,grep,find,ls,propose_edit,show_content,set_agent_env",
		"--session-dir", sessionDir,
	}
	if s.Provider != "" {
		args = append(args, "--provider", s.Provider)
	}
	if s.Model != "" {
		args = append(args, "--model", s.Model)
	}
	if s.SessionName != "" {
		args = append(args, "--name", s.SessionName)
	}

	env := []string{
		"PI_CODING_AGENT_DIR=" + agentDir,
		"PI_SKIP_VERSION_CHECK=1",
		"PI_TELEMETRY=0",
	}
	if len(s.BashWhitelist) > 0 {
		env = append(env, "COCONUT_BASH_WHITELIST="+strings.Join(s.BashWhitelist, ","))
	}
	// Fail closed (#213): only an absolute env-file path is passed to the
	// extension; a relative value would resolve against the untrusted
	// workspace cwd, which is exactly what the fix must never allow.
	// COCONUT_AGENT_ENV is ALWAYS emitted — empty when the path is
	// unusable — so an ambient COCONUT_AGENT_ENV from the app process env
	// can never leak through MergedEnv's os.Environ overlay (the extension
	// treats an empty value as unset and applies no persisted env).
	agentEnvPath := ""
	if s.AgentEnvFile != "" && filepath.IsAbs(s.AgentEnvFile) {
		agentEnvPath = s.AgentEnvFile
	}
	env = append(env, "COCONUT_AGENT_ENV="+agentEnvPath)
	if s.SystemPromptFile != "" {
		env = append(env, "COCONUT_SYSTEM_PROMPT_FILE="+s.SystemPromptFile)
	}
	if s.APIKey != "" {
		// Injection order: an explicit APIKeyEnv always wins; otherwise the
		// canonical provider table decides (nil names = ambient credentials,
		// so nothing is injected); unknown/custom providers fall back to the
		// conventional UPPER_SNAKE(provider)_API_KEY name.
		names := s.APIKeyEnv
		if len(names) == 0 {
			if knownNames, known := ProviderEnvVars(s.Provider); known {
				names = knownNames
			} else {
				upper := strings.ToUpper(strings.ReplaceAll(s.Provider, "-", "_"))
				names = []string{upper + "_API_KEY"}
			}
		}
		for _, name := range names {
			env = append(env, name+"="+s.APIKey)
		}
	}

	return LaunchSpec{Binary: binary, Args: args, Env: env, Dir: workspace}
}

// providerEnvVars is the single table mapping pi's built-in provider ids to
// the env vars pi checks for credentials (mirrors pi-ai's env-api-keys). The
// LAST entry is the canonical API-key variable. A nil slice means the
// provider uses ambient credentials (e.g. AWS) — no env var is injected.
var providerEnvVars = map[string][]string{
	"anthropic":                  {"ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"},
	"github-copilot":             {"COPILOT_GITHUB_TOKEN"},
	"openai":                     {"OPENAI_API_KEY"},
	"azure-openai-responses":     {"AZURE_OPENAI_API_KEY"},
	"openai-codex":               {"OPENAI_CODEX_API_KEY"},
	"google":                     {"GEMINI_API_KEY"},
	"google-vertex":              {"GOOGLE_CLOUD_API_KEY"},
	"groq":                       {"GROQ_API_KEY"},
	"cerebras":                   {"CEREBRAS_API_KEY"},
	"xai":                        {"XAI_API_KEY"},
	"deepseek":                   {"DEEPSEEK_API_KEY"},
	"nvidia":                     {"NVIDIA_API_KEY"},
	"openrouter":                 {"OPENROUTER_API_KEY"},
	"mistral":                    {"MISTRAL_API_KEY"},
	"huggingface":                {"HF_TOKEN"},
	"fireworks":                  {"FIREWORKS_API_KEY"},
	"together":                   {"TOGETHER_API_KEY"},
	"baseten":                    {"BASETEN_API_KEY"},
	"opencode":                   {"OPENCODE_API_KEY"},
	"opencode-go":                {"OPENCODE_API_KEY"},
	"kimi-coding":                {"KIMI_API_KEY"},
	"zai":                        {"ZAI_API_KEY"},
	"zai-coding-cn":              {"ZAI_CODING_CN_API_KEY"},
	"minimax":                    {"MINIMAX_API_KEY"},
	"minimax-cn":                 {"MINIMAX_CN_API_KEY"},
	"moonshotai":                 {"MOONSHOT_API_KEY"},
	"moonshotai-cn":              {"MOONSHOT_API_KEY"},
	"radius":                     {"RADIUS_API_KEY"},
	"vercel-ai-gateway":          {"AI_GATEWAY_API_KEY"},
	"ant-ling":                   {"ANT_LING_API_KEY"},
	"cloudflare-workers-ai":      {"CLOUDFLARE_API_KEY"},
	"cloudflare-ai-gateway":      {"CLOUDFLARE_API_KEY"},
	"qwen-token-plan":            {"QWEN_TOKEN_PLAN_API_KEY"},
	"qwen-token-plan-cn":         {"QWEN_TOKEN_PLAN_CN_API_KEY"},
	"qwen-token-plan-individual": {"QWEN_TOKEN_PLAN_API_KEY"},
	"xiaomi":                     {"XIAOMI_API_KEY"},
	"xiaomi-token-plan-cn":       {"XIAOMI_TOKEN_PLAN_CN_API_KEY"},
	"xiaomi-token-plan-ams":      {"XIAOMI_TOKEN_PLAN_AMS_API_KEY"},
	"xiaomi-token-plan-sgp":      {"XIAOMI_TOKEN_PLAN_SGP_API_KEY"},
	"amazon-bedrock":             nil, // ambient AWS credentials
}

// ProviderEnvVars returns the env var names pi checks for the provider's
// credentials. The last entry is the canonical key variable. known is false
// for non-built-in (custom) providers; a nil slice with known true means the
// provider uses ambient credentials and no env var is injected.
func ProviderEnvVars(provider string) (names []string, known bool) {
	names, known = providerEnvVars[provider]
	return names, known
}

// KnownProviderIDs returns pi's built-in provider ids, sorted.
func KnownProviderIDs() []string {
	out := make([]string, 0, len(providerEnvVars))
	for id := range providerEnvVars {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// MergedEnv returns os.Environ() overlaid with extra (duplicates removed,
// extra wins).
func MergedEnv(extra []string) []string {
	return jsonlclient.MergedEnv(os.Environ(), extra)
}
