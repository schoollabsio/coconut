package piadapter

import (
	"bufio"
	"context"
	"encoding/json"
	"github.com/jschool/coconut/internal/wire"
	"io"
	"strings"
	"testing"
	"time"
)

// fakeSidecar wires a client to in-memory pipes the test can drive.
type fakeSidecar struct {
	client   *Client
	toPi     *io.PipeReader // client's stdin
	fromPi   *io.PipeWriter // client's stdout
	writeBuf chan string
}

func newFakeSidecar() *fakeSidecar {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	f := &fakeSidecar{
		client:   NewWithPipes(stdinW, stdoutR),
		toPi:     stdinR,
		fromPi:   stdoutW,
		writeBuf: make(chan string, 64),
	}
	// Drain whatever the client writes so tests can inspect it.
	go func() {
		reader := bufio.NewReader(stdinR)
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				close(f.writeBuf)
				return
			}
			f.writeBuf <- strings.TrimRight(line, "\r\n")
		}
	}()
	return f
}

func (f *fakeSidecar) emit(t *testing.T, line string) {
	t.Helper()
	if _, err := io.WriteString(f.fromPi, line+"\n"); err != nil {
		t.Fatalf("emit: %v", err)
	}
}

func (f *fakeSidecar) nextWrite(t *testing.T) string {
	t.Helper()
	select {
	case line, ok := <-f.writeBuf:
		if !ok {
			t.Fatal("client stdin closed unexpectedly")
		}
		return line
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for client write")
		return ""
	}
}

func TestCommandResponseCorrelation(t *testing.T) {
	f := newFakeSidecar()
	defer func() { _ = f.client.Close() }()

	respCh := make(chan wire.SidecarResponse, 1)
	go func() {
		resp, err := f.client.Command(context.Background(), "get_state", nil)
		if err != nil {
			t.Errorf("command: %v", err)
		}
		respCh <- resp
	}()

	// Inspect the outgoing command and answer with the echoed id.
	sent := f.nextWrite(t)
	var cmd map[string]any
	if err := json.Unmarshal([]byte(sent), &cmd); err != nil {
		t.Fatalf("sent command not JSON: %v", err)
	}
	if cmd["type"] != "get_state" {
		t.Fatalf("command type = %v", cmd["type"])
	}
	id, _ := cmd["id"].(string)
	if id == "" {
		t.Fatal("command missing id")
	}

	f.emit(t, `{"type":"response","id":"`+id+`","command":"get_state","success":true,"data":{"sessionId":"x"}}`)

	select {
	case resp := <-respCh:
		if !resp.Success || resp.Command != "get_state" {
			t.Fatalf("bad response: %+v", resp)
		}
		var data struct {
			SessionID string `json:"sessionId"`
		}
		if err := json.Unmarshal(resp.Data, &data); err != nil || data.SessionID != "x" {
			t.Fatalf("bad data: %v %q", err, resp.Data)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no response routed")
	}
}

func TestOutOfOrderResponses(t *testing.T) {
	f := newFakeSidecar()
	defer func() { _ = f.client.Close() }()

	type result struct {
		resp wire.SidecarResponse
		err  error
	}
	r1 := make(chan result, 1)
	r2 := make(chan result, 1)

	go func() {
		r, err := f.client.Command(context.Background(), "get_state", nil)
		r1 <- result{r, err}
	}()
	first := f.nextWrite(t)
	var c1 map[string]any
	_ = json.Unmarshal([]byte(first), &c1)

	go func() {
		r, err := f.client.Command(context.Background(), "get_messages", nil)
		r2 <- result{r, err}
	}()
	second := f.nextWrite(t)
	var c2 map[string]any
	_ = json.Unmarshal([]byte(second), &c2)

	// Respond to the second command first.
	f.emit(t, `{"type":"response","id":"`+c2["id"].(string)+`","command":"get_messages","success":true,"data":{"messages":[]}}`)
	f.emit(t, `{"type":"response","id":"`+c1["id"].(string)+`","command":"get_state","success":true}`)

	for i, ch := range []chan result{r1, r2} {
		select {
		case res := <-ch:
			if res.err != nil || !res.resp.Success {
				t.Fatalf("cmd %d: %+v err=%v", i, res.resp, res.err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("cmd %d never resolved", i)
		}
	}
}

func TestEventsAndCRLF(t *testing.T) {
	f := newFakeSidecar()
	defer func() { _ = f.client.Close() }()

	// CRLF framing must be tolerated; blank lines skipped.
	f.emit(t, "{\"type\":\"agent_start\"}\r")
	f.emit(t, "")
	f.emit(t, `{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"hi"}}`)

	for _, want := range []string{"agent_start", "message_update"} {
		select {
		case ev := <-f.client.Events():
			if ev.Type != want {
				t.Fatalf("event type = %q, want %q", ev.Type, want)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("missing event %q", want)
		}
	}
}

func TestWaitForExitPipeClient(t *testing.T) {
	f := newFakeSidecar()
	defer func() { _ = f.client.Close() }()

	if f.client.WaitForExit(10 * time.Millisecond) {
		t.Fatal("pipe client exited before its output closed")
	}
	if err := f.fromPi.Close(); err != nil {
		t.Fatal(err)
	}
	if !f.client.WaitForExit(time.Second) {
		t.Fatal("pipe client did not exit after its output closed")
	}
}

func TestSendFireAndForget(t *testing.T) {
	f := newFakeSidecar()
	defer func() { _ = f.client.Close() }()

	if err := f.client.Send(map[string]any{"type": "extension_ui_response", "id": "u1", "confirmed": true}); err != nil {
		t.Fatalf("send: %v", err)
	}
	sent := f.nextWrite(t)
	var msg map[string]any
	if err := json.Unmarshal([]byte(sent), &msg); err != nil {
		t.Fatalf("sent not JSON: %v", err)
	}
	if msg["type"] != "extension_ui_response" || msg["confirmed"] != true {
		t.Fatalf("unexpected payload: %v", msg)
	}
}

func TestExitFailsPendingAndCloses(t *testing.T) {
	f := newFakeSidecar()

	errCh := make(chan error, 1)
	go func() {
		_, err := f.client.Command(context.Background(), "get_state", nil)
		errCh <- err
	}()
	_ = f.nextWrite(t) // command in flight

	// Simulate process exit: close the event stream.
	_ = f.fromPi.Close()

	select {
	case <-f.client.Exited():
	case <-time.After(2 * time.Second):
		t.Fatal("Exited never closed")
	}
	select {
	case err := <-errCh:
		if err == nil {
			t.Fatal("pending command should fail on exit")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("pending command never resolved after exit")
	}
	// Events channel must drain-close.
	for range f.client.Events() {
	}
}

func TestCommandContextTimeout(t *testing.T) {
	f := newFakeSidecar()
	defer func() { _ = f.client.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err := f.client.Command(ctx, "get_state", nil)
	if err == nil {
		t.Fatal("expected timeout error")
	}
	_ = f.nextWrite(t) // drain so the goroutine writer doesn't block
}

func TestLaunchSpecArgs(t *testing.T) {
	spec := BuildLaunchSpec(
		SidecarSettings{
			Provider:         "anthropic",
			Model:            "sonnet",
			APIKey:           "sk-test",
			BashWhitelist:    []string{"make", "go build"},
			AgentEnvFile:     "/cfg/agent/env",
			SystemPromptFile: "/cfg/agent/system-prompt.md",
			SessionName:      "demo",
		},
		"/ws", "/cfg/agent", "/cfg/sessions", "/ext/coconut.ts", "/bin/coconut-pi",
	)
	joined := strings.Join(spec.Args, " ")
	for _, want := range []string{
		"--mode rpc", "--no-extensions", "-e /ext/coconut.ts",
		"--tools read,run,grep,find,ls,propose_edit,show_content",
		"--provider anthropic", "--model sonnet",
		"--session-dir /cfg/sessions", "--name demo",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("args missing %q: %s", want, joined)
		}
	}
	envJoined := strings.Join(spec.Env, "\n")
	for _, want := range []string{
		"PI_CODING_AGENT_DIR=/cfg/agent",
		"ANTHROPIC_API_KEY=sk-test",
		"COCONUT_BASH_WHITELIST=make,go build",
		"COCONUT_AGENT_ENV=/cfg/agent/env",
		"COCONUT_SYSTEM_PROMPT_FILE=/cfg/agent/system-prompt.md",
		"PI_SKIP_VERSION_CHECK=1",
	} {
		if !strings.Contains(envJoined, want) {
			t.Errorf("env missing %q", want)
		}
	}
	if spec.Dir != "/ws" || spec.Binary != "/bin/coconut-pi" {
		t.Errorf("bad spec: %+v", spec)
	}
}

func TestMergedEnvOverride(t *testing.T) {
	t.Setenv("COCONUT_TEST_KEEP", "orig")
	t.Setenv("COCONUT_TEST_SWAP", "orig")
	merged := MergedEnv([]string{"COCONUT_TEST_SWAP=new", "COCONUT_TEST_ADD=yes"})

	seen := map[string]string{}
	for _, kv := range merged {
		if i := strings.IndexByte(kv, '='); i > 0 {
			seen[kv[:i]] = kv[i+1:]
		}
	}
	if seen["COCONUT_TEST_KEEP"] != "orig" {
		t.Error("unrelated var lost")
	}
	if seen["COCONUT_TEST_SWAP"] != "new" {
		t.Error("override did not win")
	}
	if seen["COCONUT_TEST_ADD"] != "yes" {
		t.Error("addition missing")
	}
}

// ---------------------------------------------------------------------------
// Provider → env-var mapping pins (issue #186): the canonical table in
// launch.go is the single source; these pin its observable behavior.
// ---------------------------------------------------------------------------

func TestBuildLaunchSpecAnthropicInjectsAllThreeInOrder(t *testing.T) {
	spec := BuildLaunchSpec(SidecarSettings{Provider: "anthropic", APIKey: "sk-test"},
		"/ws", "/cfg/agent", "/cfg/sessions", "/ext/coconut.ts", "/bin/pi")
	var got []string
	for _, kv := range spec.Env {
		if strings.HasPrefix(kv, "ANTHROPIC_") {
			got = append(got, strings.SplitN(kv, "=", 2)[0])
		}
	}
	want := []string{"ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"}
	if len(got) != len(want) {
		t.Fatalf("injected vars = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("injected vars = %v, want %v (declared order)", got, want)
		}
	}
	joined := strings.Join(spec.Env, "\n")
	for _, name := range want {
		if !strings.Contains(joined, name+"=sk-test") {
			t.Errorf("%s not set to the API key", name)
		}
	}
}

func TestBuildLaunchSpecGoogleInjectsGeminiOnly(t *testing.T) {
	spec := BuildLaunchSpec(SidecarSettings{Provider: "google", APIKey: "g-key"},
		"/ws", "/cfg/agent", "/cfg/sessions", "/ext/coconut.ts", "/bin/pi")
	joined := strings.Join(spec.Env, "\n")
	if !strings.Contains(joined, "GEMINI_API_KEY=g-key") {
		t.Errorf("missing GEMINI_API_KEY injection: %v", spec.Env)
	}
	for _, kv := range spec.Env {
		if strings.HasPrefix(kv, "GOOGLE_API_KEY=") {
			t.Errorf("GOOGLE_API_KEY must not be injected (no alias): %q", kv)
		}
	}
}

func TestBuildLaunchSpecAmazonBedrockInjectsNothing(t *testing.T) {
	spec := BuildLaunchSpec(SidecarSettings{Provider: "amazon-bedrock", APIKey: "should-not-appear"},
		"/ws", "/cfg/agent", "/cfg/sessions", "/ext/coconut.ts", "/bin/pi")
	for _, kv := range spec.Env {
		if strings.Contains(kv, "should-not-appear") || strings.HasSuffix(strings.SplitN(kv, "=", 2)[0], "_API_KEY") {
			t.Errorf("amazon-bedrock uses ambient credentials; nothing may be injected, got %q", kv)
		}
	}
}

func TestBuildLaunchSpecUnknownProviderUsesConvention(t *testing.T) {
	spec := BuildLaunchSpec(SidecarSettings{Provider: "acme", APIKey: "a-key"},
		"/ws", "/cfg/agent", "/cfg/sessions", "/ext/coconut.ts", "/bin/pi")
	joined := strings.Join(spec.Env, "\n")
	if !strings.Contains(joined, "ACME_API_KEY=a-key") {
		t.Errorf("missing conventional ACME_API_KEY injection: %v", spec.Env)
	}
	// Multi-word ids keep the UPPER_SNAKE conversion.
	spec = BuildLaunchSpec(SidecarSettings{Provider: "my-provider", APIKey: "a-key"},
		"/ws", "/cfg/agent", "/cfg/sessions", "/ext/coconut.ts", "/bin/pi")
	joined = strings.Join(spec.Env, "\n")
	if !strings.Contains(joined, "MY_PROVIDER_API_KEY=a-key") {
		t.Errorf("missing conventional MY_PROVIDER_API_KEY injection: %v", spec.Env)
	}
}

func TestBuildLaunchSpecExplicitAPIKeyEnvWins(t *testing.T) {
	spec := BuildLaunchSpec(SidecarSettings{
		Provider:  "anthropic",
		APIKey:    "sk-test",
		APIKeyEnv: []string{"CUSTOM_PROXY_KEY"},
	}, "/ws", "/cfg/agent", "/cfg/sessions", "/ext/coconut.ts", "/bin/pi")
	joined := strings.Join(spec.Env, "\n")
	if !strings.Contains(joined, "CUSTOM_PROXY_KEY=sk-test") {
		t.Errorf("explicit APIKeyEnv not used: %v", spec.Env)
	}
	for _, kv := range spec.Env {
		if strings.HasPrefix(kv, "ANTHROPIC_") {
			t.Errorf("explicit APIKeyEnv must win over the provider table; got %q", kv)
		}
	}
}

func TestProviderEnvVarsLookupPins(t *testing.T) {
	if names, known := ProviderEnvVars("anthropic"); !known || len(names) != 3 {
		t.Fatalf("anthropic = %v, %v; want 3 names, known", names, known)
	}
	if names, _ := ProviderEnvVars("google"); len(names) != 1 || names[0] != "GEMINI_API_KEY" {
		t.Fatalf("google = %v; want [GEMINI_API_KEY]", names)
	}
	if names, known := ProviderEnvVars("amazon-bedrock"); !known || names != nil {
		t.Fatalf("amazon-bedrock = %v, %v; want (nil, true) — ambient credentials", names, known)
	}
	if names, known := ProviderEnvVars("acme"); known || names != nil {
		t.Fatalf("acme = %v, %v; want (nil, false)", names, known)
	}
}

func TestKnownProviderIDsPins(t *testing.T) {
	got := KnownProviderIDs()
	want := []string{
		"amazon-bedrock", "ant-ling", "anthropic", "azure-openai-responses",
		"baseten", "cerebras", "cloudflare-ai-gateway", "cloudflare-workers-ai",
		"deepseek", "fireworks", "github-copilot", "google", "google-vertex",
		"groq", "huggingface", "kimi-coding", "minimax", "minimax-cn",
		"mistral", "moonshotai", "moonshotai-cn", "nvidia", "openai",
		"openai-codex", "opencode", "opencode-go", "openrouter",
		"qwen-token-plan", "qwen-token-plan-cn", "qwen-token-plan-individual",
		"radius", "together", "vercel-ai-gateway", "xai", "xiaomi",
		"xiaomi-token-plan-ams", "xiaomi-token-plan-cn", "xiaomi-token-plan-sgp",
		"zai", "zai-coding-cn",
	}
	// Guard against a stale pin drifting from the table itself.
	if len(got) != len(want) {
		t.Fatalf("KnownProviderIDs() has %d entries, pinned %d", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("KnownProviderIDs()[%d] = %q, want %q\n got: %v\nwant: %v", i, got[i], want[i], got, want)
		}
	}
}
