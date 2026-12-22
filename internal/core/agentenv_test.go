package core

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Issue #213: the per-agent env file must live in the app config dir, keyed
// by workspace + agent slug — never inside the (potentially untrusted)
// workspace. These tests pin the keying/determinism and the launch-spec
// plumbing (fakepi seam + real spec) that hands the relocated path to the
// sidecar via COCONUT_AGENT_ENV.

func TestAgentEnvFileIsConfigDirKeyedByWorkspaceAndSlug(t *testing.T) {
	configDir := filepath.Join(string(filepath.Separator), "tmp", "coconut-config-213")
	workspace := filepath.Join(string(filepath.Separator), "Users", "me", "projects", "my app")

	got, err := AgentEnvFile(configDir, workspace, "primary")
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(configDir, "agents", workspaceEnvKey(workspace), "primary", "env")
	if got != want {
		t.Fatalf("AgentEnvFile = %q, want %q", got, want)
	}

	// Deterministic: the same workspace + slug always map to the same file.
	again, err := AgentEnvFile(configDir, workspace, "primary")
	if err != nil || again != got {
		t.Fatalf("AgentEnvFile not deterministic: %q / %q (err %v)", got, again, err)
	}

	// Different workspaces never share an env file (even with the same base
	// name), and different slugs never share one either.
	other := filepath.Join(string(filepath.Separator), "Users", "you", "projects", "my app")
	otherWS, err := AgentEnvFile(configDir, other, "primary")
	if err != nil || otherWS == got {
		t.Fatalf("workspace keying collision: %q == %q (err %v)", got, otherWS, err)
	}
	otherSlug, err := AgentEnvFile(configDir, workspace, "helper")
	if err != nil || otherSlug == got {
		t.Fatalf("slug keying collision: %q == %q (err %v)", got, otherSlug, err)
	}

	// The path is always inside the config dir and never inside the workspace.
	if !strings.HasPrefix(got, configDir+string(filepath.Separator)) {
		t.Fatalf("env file %q is not inside config dir %q", got, configDir)
	}
	wsRoot, err := filepath.Abs(workspace)
	if err != nil {
		t.Fatal(err)
	}
	if strings.HasPrefix(got, wsRoot+string(filepath.Separator)) || got == wsRoot {
		t.Fatalf("env file %q resolves inside the workspace", got)
	}
}

func TestAgentEnvFileSanitizesUnusableComponents(t *testing.T) {
	configDir := t.TempDir()
	// A workspace at the filesystem root has basename "/" → sanitize must
	// produce a usable component, never "." or "..".
	got, err := AgentEnvFile(configDir, string(filepath.Separator), "primary")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(got, "..") || filepath.Base(filepath.Dir(got)) == "." {
		t.Fatalf("degenerate workspace produced unusable env path %q", got)
	}
	// Empty slug fails closed: no path, error.
	if p, err := AgentEnvFile(configDir, configDir, ""); err == nil || p != "" {
		t.Fatalf("empty slug: got (%q, %v), want error and empty path", p, err)
	}
	// Empty config dir fails closed.
	if p, err := AgentEnvFile("", configDir, "primary"); err == nil || p != "" {
		t.Fatalf("empty config dir: got (%q, %v), want error and empty path", p, err)
	}
}

// envValue extracts KEY=... from a launch-spec env slice.
func envValue(env []string, key string) (string, bool) {
	prefix := key + "="
	for _, kv := range env {
		if strings.HasPrefix(kv, prefix) {
			return kv[len(prefix):], true
		}
	}
	return "", false
}

func TestBuildLaunchSpecPointsAgentEnvAtConfigDir(t *testing.T) {
	configDir := t.TempDir()
	workspace := t.TempDir()
	sessionDir := filepath.Join(workspace, ".coconut", "agents", "primary", "sessions")
	slug := "primary"

	t.Run("fakepi seam", func(t *testing.T) {
		fake := filepath.Join(t.TempDir(), "fakepi")
		if err := os.WriteFile(fake, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Setenv("COCONUT_PI_BINARY", fake)
		t.Setenv("COCONUT_PI_SCENARIO", "")

		spec := buildLaunchSpec(EngineConfig{ConfigDir: configDir}, Settings{}, "Primary", workspace, slug, sessionDir)
		got, ok := envValue(spec.Env, "COCONUT_AGENT_ENV")
		if !ok {
			t.Fatal("fakepi spec has no COCONUT_AGENT_ENV")
		}
		want, err := AgentEnvFile(configDir, workspace, slug)
		if err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Fatalf("COCONUT_AGENT_ENV = %q, want config-dir path %q", got, want)
		}
		// The env file must never point into the workspace.
		if strings.HasPrefix(got, workspace+string(filepath.Separator)) {
			t.Fatalf("COCONUT_AGENT_ENV %q resolves inside the workspace", got)
		}
		// The system-prompt plumbing is unchanged (still the workspace agent
		// dir — out of scope for #213).
		if pf, ok := envValue(spec.Env, "COCONUT_SYSTEM_PROMPT_FILE"); !ok || pf != filepath.Join(filepath.Dir(sessionDir), "system-prompt.md") {
			t.Fatalf("COCONUT_SYSTEM_PROMPT_FILE = %q (present %v), want the workspace agent-dir path", pf, ok)
		}
	})

	t.Run("real launch spec", func(t *testing.T) {
		t.Setenv("COCONUT_PI_BINARY", "")
		t.Setenv("COCONUT_PI_SCENARIO", "")

		spec := buildLaunchSpec(EngineConfig{ConfigDir: configDir, SelfPath: ""}, Settings{Provider: "anthropic"}, "Primary", workspace, slug, sessionDir)
		got, ok := envValue(spec.Env, "COCONUT_AGENT_ENV")
		if !ok {
			t.Fatal("real spec has no COCONUT_AGENT_ENV")
		}
		want, err := AgentEnvFile(configDir, workspace, slug)
		if err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Fatalf("COCONUT_AGENT_ENV = %q, want config-dir path %q", got, want)
		}
		if strings.HasPrefix(got, workspace+string(filepath.Separator)) {
			t.Fatalf("COCONUT_AGENT_ENV %q resolves inside the workspace", got)
		}
		// The set_agent_env tool (the approval-gated env channel) is in the
		// sidecar's --tools list.
		joined := strings.Join(spec.Args, " ")
		if !strings.Contains(joined, "set_agent_env") {
			t.Fatalf("launch args do not include set_agent_env: %v", spec.Args)
		}
	})
}
