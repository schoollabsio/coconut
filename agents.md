# agents.md — Coconut: A human-in-the-loop coding agent

Coconut is a desktop coding-agent app: chat with an agent that works in a
folder you choose, watch its unified railed timeline of messages and tool
calls, and approve every file edit before it lands. Agent output documents
render into the content modal.

Architecture:

```
┌──────────────┐   JSONL RPC   ┌───────────────┐   Wails IPC   ┌──────────────┐
│ pi sidecar   │ ◄───────────► │ Go backend    │ ◄───────────► │ React UI     │
│ (agent loop) │               │ (actor, seq,  │               │ (UI store,   │
│ + coconut.ts │               │  snapshots)   │               │  components) │
└──────────────┘               └───────────────┘               └──────────────┘
```

- **pi sidecar** — the real `pi` agent in `--mode rpc`, launched with an
  isolated config dir and the coconut extension (`pi-extension/coconut.ts`),
  which registers `propose_edit` / `show_content` tools and gates bash
  commands behind approvals (with a whitelist).
- **Go backend** (`internal/core`, `internal/piadapter`, `internal/protocol`) —
  owns domain state, normalizes pi events, sequences everything with a global
  `seq`, serves snapshots, and bridges approvals. Single-writer actor.
- **React frontend** (`frontend/`) — event-driven UI: a full-width chat
  timeline with a floating content modal (`components/content-modal.tsx`),
  plus a sidebar settings modal with structured **Provider**, **Bash / CLI**,
  and **Updates** panels; raw YAML editing is no longer exposed.

Read `docs/plans/PLAN.md` (the full technical spec) and `README.md` first.

- **Vocabulary** — see [`docs/vocabulary.md`](docs/vocabulary.md) for the canonical
  definitions of Coconut's core-concept proper nouns (pi sidecar, `propose_edit`,
  `show_content`, content library, `seq`, snapshots, approvals, agents/sessions,
  etc.). When a change introduces, renames, or redefines a core concept, update
  the matching entry in `docs/vocabulary.md` so it stays current.

---

## Key design principles

### 1. Approval-gated editing
The **only** file-modification channel is `propose_edit` (a pi tool
registered by `pi-extension/coconut.ts`). Built-in `edit`/`write` tools are
NOT available. Edits address lines by **hash**: `read` prints a short digest in
front of every line (`a3kf | text`), and an edit is `{ hash, newText }`
(`newText: ""` deletes the line, `endHash` spans an inclusive range,
`insert: "before" | "after"` adds lines beside the anchor). A hash identifies a
line by its own content, so a batch of edits cannot drift onto the wrong line
when an earlier edit shifts numbering — and a stale or ambiguous hash errors
instead of guessing. Legacy exact-match `oldText` edits remain supported; all
edits apply sequentially. The algorithm is mirrored in
`pi-extension/hashline.ts` ↔ `internal/core/hashline.go`, pinned by
`testdata/hashline_golden.json`.

### 2. Go owns domain truth
The Go backend is a **single-writer actor** (`core.Engine.Run`). All domain
mutation happens on one goroutine. Frontend commands are queued via `inbox`;
pi events arrive via `inbox`; everything is processed sequentially.

### 3. Global sequencing
Every backend event carries a monotonically increasing `seq`. The frontend
checks for gaps (`ev.seq !== lastBackendSeq + 1`) and resyncs via snapshot.
Stream messages (token deltas) are unsequenced but coalesced (latest-wins
per stream, flushed ~12ms and on every sequenced event).

### 4. Stream payloads are cumulative
`agent.token` carries the cumulative text of the in-flight assistant message
(not deltas). `agent.tool.output` carries cumulative partial output. This
makes dropped messages self-healing.

### 5. No direct pi ↔ frontend access
The frontend talks only to Go. Go owns the pi process lifecycle and never
exposes pi events raw.

### 6. The login helper is the one non-Go backend process
Provider auth (OAuth sign-in, API keys, credential status) is driven by a
small TypeScript helper (`pi-login/helper.ts`, compiled to `coconut-login`
next to the sidecar) that imports pi's public `ModelRuntime` SDK and speaks
JSONL over stdio to the Go actor. This is a deliberate exception to
"everything in Go", decided because:

- pi's OAuth adapters (github-copilot, anthropic, openai-codex, openrouter,
  xai, radius, …) are TypeScript maintained upstream in pi-ai — provider
  endpoints, token shapes and refresh logic change with pi releases. A Go
  port would own a copy of a moving target with no upstream to track.
- `ModelRuntime.login()` already persists credentials to `auth.json`
  (0600, file-locked) and auto-refreshes tokens; the helper is only a thin
  transport shim over its `prompt()`/`notify()` interaction callbacks.
- The alternatives were worse: pi's RPC protocol has no headless login
  command (`/login` is TUI-only, `pi auth check` is inspect-only), the
  extension API cannot trigger *built-in* provider logins, and PTY-driving
  the interactive TUI means parsing ANSI.
- If pi ever ships headless login in its RPC protocol, the helper collapses
  to a few lines of command plumbing and can be dropped.

---

## Layout

```
.
├── app.go, main.go            # Wails app bindings (Command / RequestSnapshot / emit)
├── docs/plans/PLAN.md         # Technical specification (read this)
├── docs/mockups/             # Design mockups
├── agents.md                  # This file
├── README.md                  # Project overview + dev/packaging instructions
├── frontend/                  # React + TypeScript + Vite + Tailwind
│   ├── src/
│   │   ├── backend.ts         # BackendClient: Wails ↔ protocol bridge
│   │   ├── protocol.ts        # Mirror of internal/protocol (keep in sync)
│   │   ├── timeline.ts        # pure buildTimeline(messages, toolCalls)
│   │   ├── rail-geometry.ts   # measured bullets → SVG rail paths
│   │   ├── approval-actions.ts # global ⌘⏎ approval targeting / dismiss-on-send
│   │   ├── store.ts           # UIStore (single client-side state store; auth slice)
│   │   ├── store.test.ts      # Vitest tests for the store
│   │   ├── store-state.ts     # UIState / auth / notification types + initial value
│   │   ├── store-events.ts    # event-name → handler registry over per-domain ctx slices
│   │   ├── store-agent-events.ts # agent run / message / tool + approval handlers
│   │   ├── store-content-events.ts # content / settings / session / workspace handlers
│   │   ├── store-auth-events.ts # auth.login.* flow handlers
│   │   ├── store-snapshot.ts  # pure snapshot → state patch (focus reconciliation)
│   │   ├── store-streams.ts   # cumulative token/thinking payload application
│   │   ├── app.tsx            # Orchestrator: connect → snapshot → live events
│   │   ├── use-auth-status.ts # header chip: keep provider credential status fresh
│   │   ├── auth-protocol.ts   # auth wire shapes (re-exported by protocol.ts)
│   │   ├── components/        # Chat, ContentModal, Header, SettingsModal, BashCliPanel
│   │   │   ├── chat/          # chat-list, chat-form, rail rows, chat-utils
│   │   │   ├── content/       # tool-call-view, content-picker, diff-view,
│   │   │   │                  # html-preview, empty-panel, panel-header…
│   │   │   ├── content-modal.tsx # the content modal floating over the chat
│   │   │   ├── provider/      # the provider panel split (select, credentials,
│   │   │   │                  # model select, login flow, apply)
│   │   │   └── agent-picker/  # agent/session browser (+ system-prompt-section)
│   │   └── index.css          # Tailwind import
│   └── dist/                  # Embedded via go:embed (built by `bun run build`)
├── internal/
│   ├── core/                  # Engine, domain state, normalizer, commands, settings, diff
│   │   ├── engine.go          # Actor loop, emission, stream coalescing
│   │   ├── commands.go        # Command routing (frontend → backend)
│   │   ├── normalize.go       # pi event normalization (pi → domain)
│   │   ├── state.go           # domainState (actor-owned, no locks)
│   │   ├── sidecar.go         # Sidecar lifecycle, launch spec, session restore
│   │   ├── auth.go            # Login-helper lifecycle + auth command handlers
│   │   ├── settings.go        # settings.yaml parsing, validation, models.json generation
│   │   ├── diff.go            # applyEdits, buildUnifiedDiff
│   │   ├── hashline.go        # hashline hashing/resolution (TS mirror: pi-extension/hashline.ts)
│   │   └── *_test.go          # Integration tests against fakepi (+ opt-in real-helper tests)
│   ├── piadapter/
│   │   └── piadapter.go        # JSONL RPC client + sidecar process lifecycle
│   ├── pilogin/
│   │   ├── pilogin.go          # coconut-login helper client (JSONL, type-routed)
│   │   └── pilogin_test.go     # Unit tests with a scripted fake helper
│   └── protocol/
│       └── protocol.go         # Envelope types shared Go ↔ frontend
├── internal/sidecarbuild/      # Tests only: the contract scripts/build-sidecar.sh
│   └── build_sidecar_test.go  #   must obey (a stale node_modules tree is never bundled)
├── pi-pkg/                    # Sidecar version pin: committed manifest + lockfile
│   ├── package.json            #   exact pin on @earendil-works/pi-coding-agent
│   ├── package-lock.json       #   whole tree locked, so every machine bundles the same bytes
│   └── node_modules/           #   gitignored; materialized by `npm ci` on every build
├── pi-login/
│   ├── helper.ts               # coconut-login source (TypeScript; compiled at build time)
│   ├── protocol.ts             # the stdio frame contract + the exception-to-frame seam
│   └── protocol.test.ts        # bun tests for that seam
├── pi-extension/
│   ├── coconut.ts              # Registered pi extension: approve-gated tools
│   ├── hashline.ts             # Line hashing/resolution (Go mirror: internal/core/hashline.go)
│   └── hashline.test.ts        # bun tests, incl. the shared golden vector
├── cmd/fakepi/                 # Scripted pi stand-in for testing/dev
│   ├── main.go                 # CLI entry
│   ├── scenario.go             # Scenario step execution
│   ├── state.go                # Fakepi internal state
│   └── README.md               # Detailed wiring contract docs
├── testdata/scenarios/         # .json scenario files for fakepi
├── scripts/                    # Packaging (macOS codesign, etc.)
├── go.mod
├── wails.json
└── .gitignore
```

`pi-pkg/` has no source of its own: it exists purely to pin the sidecar
version. See **Building and packaging** below for the recipe.

---

## Development

Requires Go ≥ 1.24 (go.mod says go 1.26), Node ≥ 20, and the wails **v3** CLI
(installs as `wails3`; the v2 CLI does not understand a v3 go.mod):
```bash
go install github.com/wailsapp/wails/v3/cmd/wails@beta
```

### Dev against the fake sidecar (token-free)

```bash
go build -o build/bin/fakepi ./cmd/fakepi
export COCONUT_PI_BINARY="$PWD/build/bin/fakepi"
export COCONUT_PI_SCENARIO="$PWD/testdata/scenarios/todo-app.json"
wails3 dev
```

### Dev against the real pi

```bash
unset COCONUT_PI_BINARY COCONUT_PI_SCENARIO
wails3 dev
```
The app uses an isolated config dir; enter an API key once in the Settings
modal. `COCONUT_CONFIG_DIR` overrides the config location.

### Git hooks (gofmt + eslint on commit)

A version-controlled pre-commit hook lives in `.githooks/pre-commit` and is
installed by setting `core.hooksPath` (so the hooks are shared across the
team rather than kept in a per-local `.git/hooks`):

```bash
task configure:hooks   # runs: git config core.hooksPath .githooks
```

On every commit the hook acts only on the staged files:

- **Go** — runs `gofmt -w` on each staged `.go` file in place, re-stages it,
  and lets the commit proceed. It blocks the commit only if `gofmt` hits a
  syntax error it cannot format.
- **Frontend** — when any staged `frontend/src/*.ts`/`.tsx` file is present, it
  runs `eslint src --fix` (the same scope as `npm run lint`),
  re-stages any auto-fixed files, and lets the commit proceed. It blocks the
  commit only when eslint reports an error that `--fix` cannot resolve.

The hook never silently passes on an unfixable violation. If `gofmt` or
`eslint` isn't installed in the environment, the relevant check is skipped
with a warning instead of blocking the commit.

---

## Common workflows

### Add a new tool / approval kind
1. Register the tool in `pi-extension/coconut.ts` with a
   `ctx.ui.confirm("coconut://<kind>", jsonString)` gate.
2. In `internal/core/normalize.go`: handle `extension_ui_request` — parse
   the title, compute a diff (see `buildUnifiedDiff` in `diff.go`) if
   applicable, and call `registerApprovalLocked` with a new
   `protocol.ApprovalKind*`.
3. In `internal/protocol/protocol.go`: add the kind constant and the
   relevant `ApprovalRequest` fields (mirrored in `frontend/src/protocol.ts`).
4. In `frontend/src/components/chat/approval-card-row.tsx`: render the new kind's
   card body — What/Why, the steps breakdown, and the Approve/Dismiss row are
   shared, so usually only the command/path/diff slot is kind-specific.

### Add a frontend command
1. Add `CmdXxx = "xxx"` in `internal/protocol/protocol.go` AND the matching
   entry in `frontend/src/protocol.ts` (these are manually mirrored).
2. Add a `case protocol.CmdXxx:` in `internal/core/commands.go`.
3. Add a handler that either responds synchronously via the `respond` channel
   or uses `viaPi` for async pi-backed work.
4. Add the call site in the relevant React component using
   `client.command(Cmd.Xxx, {...})`.

### Add a backend event
1. Add `EvXxx = "xxx"` in `internal/protocol/protocol.go` AND
   `Ev.Xxx = "xxx"` in `frontend/src/protocol.ts`.
2. Emit it in `internal/core/normalize.go` via `e.emitEvent(...)`.
3. Add a handler to the matching table (`store-agent-events.ts` / `store-content-events.ts`
   / `store-auth-events.ts`) keyed by `Ev.Xxx`; `store-events.ts` composes them.
   `applyEvent` only sequences (duplicate drop, seq-gap resync) and dispatches —
   it holds no domain logic. An event name with no entry is ignored (safe to
   skip v1 events your component doesn't need).

### Add a backend stream
1. Add `StreamXxx = "xxx"` in `internal/protocol/protocol.go` AND
   `Stream.Xxx = "xxx"` in `frontend/src/protocol.ts`.
2. The stream payload should be cumulative (latest-wins per item).
3. Emit via `e.emitStream(...)`.
4. Handle in `frontend/src/store.ts` within `applyStream`. Streams are
   buffered and flushed via `requestAnimationFrame`; for high-frequency
   updates this is fine.

### Edit the diff preview for a file approval
The diff is computed server-side in `internal/core/diff.go`:
`applyEdits` (hashline-resolved or legacy exact-match, sequential) produces
newContent; `buildUnifiedDiff` renders `--- a/file` / `+++ b/file` headers,
a `@@ proposed changes @@` hunk header, 3 lines of context, and `…`
elisions for collapsed context. The frontend (`components/content/diff-view.tsx`)
renders by prefix: ` `, `-`, `+`, `@`, `…`.

---

## Protocol conventions (read `internal/protocol/protocol.go`)

- **Command** → **CommandResponse** (ok + payload | error {code, message})
- **Event**: sequenced (seq, name, payload, timestamp, correlationId)
- **Stream**: unsequenced, cumulative payload (agent.token, agent.tool.output)
- **Snapshot**: replaces backend-derived frontend state (seq + full state tree)

All messages share the base envelope: `{type, id?, payload, correlationId?, error?}`.

### Commands (frontend → backend)
| Command | Payload | Description |
|---|---|---|
| `session.restore` | `{}` | Startup bootstrap: reopen last workspace's last agent |
| `agent.open` | `{slug\|name, sessionFile?, new?}` | Open/create an agent, optionally at a session |
| `agent.rename` | `{name}` | Rename the current agent (dir move deferred) |
| `agent.reset` | `{}` | New underlying pi session for the current agent |
| `agent.list` | `{}` | Scan workspace agents + sessions |
| `workspace.pick` | `{}` | Open native directory picker |
| `workspace.set` | `{path}` | Set workspace; responds `{workspace, agents, needsPick}` — when agents exist the sidecar does NOT auto-start (frontend shows the picker) |
| `agent.start` | `{prompt}` | Start an agent run |
| `agent.cancel` | `{}` | Cancel current agent run |
| `agent.approval.respond` | `{approvalId, decision}` | Respond to an approval |
| `configuration.get` | `{}` | Read secret-free structured provider/model/whitelist state |
| `configuration.select` | `{provider, model}` | Select provider/model; literal model switches can avoid restart |
| `configuration.whitelist.save` | `{entries}` | Save the Bash / CLI command whitelist |
| `custom_provider.list` | `{}` | List redacted custom providers |
| `custom_provider.save` | structured provider draft | Save provider, models, Reasoning, and backend credentials |
| `custom_provider.remove` | `{id}` | Remove a custom provider and its credentials |
| `custom_provider.discover_models` | base URL/API or `providerId` | Discover OpenAI-compatible models |
| `auth.status` | `{}` | Providers + auth capabilities + credential status + active provider/model (no secrets) |
| `auth.login` | `{provider, authType}` | Start a login (OAuth or API-key); responds immediately with `loginId`, progress via `auth.login.*` events |
| `auth.login.prompt` | `{promptId, value?, cancel?}` | Answer a pending login prompt |
| `auth.login.cancel` | `{loginId?}` | Abort the in-flight login |
| `auth.logout` | `{provider}` | Remove a provider credential (restarts sidecar) |
| `auth.set_api_key` | `{provider, key}` | Store an API key in auth.json (restarts sidecar) |
| `auth.models` | `{provider?}` | Models usable under current credentials |

### Events (backend → frontend)
| Event | Stream? | Description |
|---|---|---|
| `session.restored` | No | Agent/session opened; frontend re-pulls a snapshot |
| `workspace.changed` | No | Workspace changed; payload `{workspace, agents, needsPick}` |
| `agent.session.reset` | No | New pi session started in place (transcript kept on disk) |
| `agent.started` | No | Agent session started |
| `agent.status.changed` | No | Agent status (idle/reasoning/generating/running_tool/awaiting_tool_approval/error) |
| `agent.message.appended` | No | New message in conversation |
| `agent.tool.started` | No | Tool call began |
| `agent.tool.completed` | No | Tool call finished |
| `agent.approval.requested` | No | Approval requested (surfaced as UI) |
| `agent.approval.resolved` | No | Approval resolved |
| `agent.completed` | No | Agent run finished |
| `agent.failed` | No | Agent run failed |
| `agent.sidecar.lost` | No | Sidecar process exited unexpectedly |
| `content.updated` | No | show_content document promoted to the content modal |
| `settings.changed` | No | Settings updated |
| `notification.created` | No | Show a notification |
| `auth.login.started` | No | Login flow started (`{loginId, provider, authType}`) |
| `auth.login.step` | No | A login step: helper notify event (`{loginId, event}` — info/auth_url/device_code/progress) |
| `auth.login.prompt` | No | Interactive prompt to answer (`{loginId, promptId, prompt}` — text/secret/select/manual_code) |
| `auth.login.completed` | No | Login finished successfully |
| `auth.login.cancelled` | No | Login cancelled by user |
| `auth.login.failed` | No | Login failed (`{loginId, message}`) |

### Streams
| Stream | Payload | Notes |
|---|---|---|
| `agent.token` | `{messageId, text}` | Cumulative text of in-flight assistant message |
| `agent.tool.output` | `{toolCallId, text}` | Cumulative partial tool output |

### Approval kinds
| Kind | Fields |
|---|---|
| `propose_edit` | `path`, `what`, `why`, `steps`, `diff` |
| `bash` | `command`, `what`, `why`, `steps` |

Approvals are chat-first: the modal shows a tool call's detail (and pinned
diffs), never an approval. The approval card lives in the chat timeline.

### Approval decisions
`allow` (approve) or `dismiss` (skip — the agent is told in chat, not retried automatically).

---

## Backend architecture

### Engine (`internal/core/engine.go`) — single-writer actor
All state mutation on one goroutine via `inbox` channel. Public methods
(`HandleCommand`, `RequestSnapshot`, `Shutdown`) send to `inbox`; they're
safe from any goroutine.

Key methods:
- `Run(ctx)` — the actor loop
- `handle(in)` — dispatches `cmdInput`, `snapshotInput`, `piEventInput`,
  `piRespInput`, `loginEventInput`, `loginGoneInput`, `loginRespInput`,
  `flushInput`, `shutdownInput`
- `emitEvent(name, payload, correlationID)` — flushes pending streams first,
  assigns next `seq`, emits via `cfg.Emit`
- `emitStream(name, payload)` — coalesces (latest-wins per name), schedules
  flush via `time.AfterFunc(12ms)`
- `sendPi(name, fields, cont)` — sends a pi command, runs continuation on
  the actor goroutine via `piRespInput`

### Command routing (`internal/core/commands.go`)
Maps `CmdXxx` → `cmdXxx` handler. Handlers respond synchronously via the
buffered `respond` channel, or use `viaPi` for async pi-backed work.
**Never block the actor waiting for a continuation** — that deadlocks.

### Event normalization (`internal/core/normalize.go`)
Translates raw pi events into domain mutations + backend emissions.
`setStatus` only emits `agent.status.changed` on transitions.
`extension_ui_request` events with `coconut://` titles are bridged to
approval requests; `notify` method events pass through as notifications.
`show_content` completions promote the call args into the content modal
doc: mode A (`path`+`content`) renders the composed document; mode B
(`file`) re-reads the named file off disk (relative to the workspace) so
its contents never enter the model transcript. Errors become notifications.

### Sidecar lifecycle (`internal/core/sidecar.go`)
- `startSidecarLocked` — launches pi, pumps events via goroutine → `inbox`,
  does post-start `get_state`, optionally restores session via
  `switch_session`, rebuilds message history.
- `stopSidecarLocked` — closes pi client + kills process.
- `onSidecarGone` — handles unexpected exit: emits `agent.sidecar.lost` and
  `agent.failed`, then single automatic restart with session restore.
- `buildLaunchSpec` — assembles the pi command line; checks
  `COCONUT_PI_BINARY` for dev/fakepi.

### Login helper (`pi-login/helper.ts` → `coconut-login`, `internal/core/auth.go`, `internal/pilogin/`)
Provider credentials are managed by a second helper process, the
**coconut-login** driver (design rationale: principle #6 above):

- **Source** `pi-login/helper.ts` — a JSONL-over-stdio shim over
  pi's `ModelRuntime` SDK (`login` / `setRuntimeApiKey` / `logout` /
  `checkAuth` / `listCredentials` / `getAvailable`). Stdout carries
  protocol lines only; diagnostics go to stderr. Each handler supplies only
  the payload of its own success frame; `pi-login/protocol.ts` owns the frame
  types, the message stringification and the cancel rule, and translates a
  throw into the matching `error`/`cancelled` frame, so no handler carries its
  own catch-and-emit block.
- **Client** `internal/pilogin/` — process lifecycle + command/response
  correlation. Unlike pi's RPC (a `type:"response"` envelope), helper
  responses carry their own result type, so routing is **by type name**:
  `done`/`cancelled`/`error`/`ack`/`status_result`/`models_result` resolve
  a pending request by `id`; `ready`/`notify`/`prompt` are events.
- **Engine glue** `internal/core/auth.go` — spawns the helper on demand
  (shared `agent/` dir with the sidecar, so `auth.json` is the same file),
  pumps events into the actor, and implements the `auth.*` command
  handlers. `auth.login` responds immediately with the `loginId` (= the
  command id); progress arrives as `auth.login.*` events. After a
  completed login / `set_api_key` / `logout`, the sidecar restarts (if
  up) so it picks up the new credential.
- **Secrets** travel frontend → helper only; Go relays without logging.
  Step events carry metadata (URLs, codes), never secret values.
- **Build** `scripts/build-sidecar.sh` compiles it next to the sidecar
  (`build/sidecar/coconut-login`): the entry is copied **inside the pi
  package** while bundling (self-reference import resolution), compiled
  with `bun build --compile`, temp entry removed. Same bun-entry
  requirement as the sidecar (OAuth flow loaders must be registered).
- **Version** the helper compiles against the same pinned pi package the
  sidecar is built from (`pi-pkg/node_modules/`, pinned to
  `@earendil-works/pi-coding-agent` 1.12.0), so the two binaries can never
  disagree about which pi version they speak. See **Building and packaging**
  below for the recipe.
- **Resolution** `pilogin.ResolveLoginHelper`: `COCONUT_LOGIN_HELPER`
  override → next to the app binary (packaged) → `build/sidecar/`
  (dev) → PATH.
- **Tests**: `internal/pilogin/pilogin_test.go` (scripted fake helper
  over pipes) and opt-in real-helper tests in
  `internal/core/auth_integration_test.go` (set
  `COCONUT_LOGIN_HELPER` + `COCONUT_TEST_AGENT_DIR`).
- **Migration**: supported legacy YAML is migrated once with a backup and
  marker. Custom provider tokens and secret headers move to the backend-only
  `custom-credentials.json` store (mode `0600`); invalid YAML is left untouched
  and surfaces a warning that blocks structured writes.

### Agent + session storage (`internal/core/slug.go`, `agents.go`)
The top-left name is a persistent, workspace-scoped AGENT identity; each
agent owns a run of pi sessions:

```
<workspace>/.coconut/agents/<agent-slug>/sessions/<timestamp>_<uuid>.jsonl
```

The slug derives from the agent name (`Frontend Agent` → `frontend-agent`).
`state.json` tracks, per workspace: `lastAgent` + `agents[slug] = {name,
pendingSlug, lastSessionFile}` (with v1/v2 migration on load). Renames
update the live session via `set_session_name` immediately; the directory
move is deferred to the next sidecar launch (`pendingSlug`, applied by
`applyPendingRename`, which re-keys the map) because pi caches the
transcript's absolute path — a mid-session move risks compaction splitting
the transcript. Legacy transcripts outside the workspace are adopted (moved
in) at launch; the pre-agents `.coconut/sessions/<slug>/` layout migrates
into `agents/<slug>/sessions/` when the workspace is opened (`workspace.set`
/ `agent.list`, via `ensureWorkspaceLayoutLocked`, before the inventory
scan). `.coconut/.gitignore` (`*`) keeps
transcripts out of accidental commits.

`scanAgentsLocked` (`agents.go`) inventories the workspace for the picker:
per agent, sessions newest-first with start time (from the `session` header
line), preview (first user message), size, and current markers. Abandoned
empty launch transcripts (pi creates one per process start, then
`switch_session` walks away) are hidden. Agent display names resolve:
state.json → newest session's `session_info.name` → humanized slug.

### Settings (`internal/core/settings.go`, `configuration_store.go`)
`settings.yaml` is private backend persistence, not a frontend editor. The
structured `configuration.*` and `custom_provider.*` commands own writes:
- Supported legacy YAML is migrated once, with a backup and marker; invalid
  YAML remains byte-for-byte untouched and returns a migration warning.
- A migration warning blocks later structured saves until the file is fixed or
  reloaded, preventing an inadvertent overwrite.
- Provider config (`providers:`) is translated to pi's private `models.json`;
  custom tokens and secret headers are injected only into that private file.
- Custom credentials live in backend-only `custom-credentials.json` (mode
  `0600`), never in frontend payloads or logs.
- Built-in provider API keys use pi's credential helper; `COCONUT_BASH_WHITELIST`
  entries are merged into a launch-only sidecar copy, not saved by the UI.
- Persistence errors block saving; migration warnings require recovery.

### Diff (`internal/core/diff.go`)
- `applyEdits` — sequential hashline edits (`{hash, endHash?, insert?, newText}`,
  resolved by `applyHashlineEdit`) or legacy exact-match replacements (first occurrence wins).
- `buildUnifiedDiff` — renders `--- a/file` / `+++ b/file` headers,
  `@@ proposed changes @@` hunk, 3 lines context, `…` elisions.

### Protocol (`internal/protocol/protocol.go`)
Go types shared between backend and (manually mirrored to) frontend.
See Protocol conventions above.

### Pi adapter (`internal/piadapter/piadapter.go`)
JSONL RPC client. Owns process lifecycle, command/response correlation
(by `id`), and raw event stream. Deliberately knows nothing about coconut's
domain — normalization lives in `internal/core`.

---

## Frontend architecture

### BackendClient (`frontend/src/backend.ts`)
Wires Wails bindings:
- `command(name, payload)` → `window.go.main.App.Command`
- `requestSnapshot()` → `window.go.main.App.RequestSnapshot`
- `onMessage(handler)` → `window.runtime.EventsOn("backend", ...)`

### UIStore (`frontend/src/store.ts`)
Framework-free store with a React binding via `useSyncExternalStore`. The class
keeps only sequencing, stream buffering and the local UI setters; the logic it
used to inline lives in the `store*` modules beside it.
- `applyBackendMessage(msg)` — dispatches to `applySnapshot`, `applyEvent`,
  or `bufferStream`.
- `applyEvent` — seq-gap detection → `resync()`, then `EVENT_HANDLERS[ev.name]`.
  It owns sequencing only; domain mutation lives in the handler tables.
- `store-state.ts` — `UIState` / `AuthState` / `AuthLoginFlow` / `Notification`
  plus `initialState`, no behavior. `store.ts` re-exports the types so
  components still import them from `'./store'`; helper modules import them here.
- `store-events.ts` — the composed `Ev.*` → handler registry. Each domain
  declares the slice of the store its handlers may touch, and types its own
  handler with it: `AgentEventCtx` (`state`, `set`, `setAgent`,
  `pushNotification`, `syncClocks`, `finalized`), `ContentEventCtx` (`set`,
  `pushNotification`), `SessionEventCtx` (`state`, `set`, `finalized`,
  `resync`), `AuthEventCtx` (`state`, `set`, `beginAuthLogin`), `StreamCtx`
  and `UpdateTarget`. `EventCtx` is the aggregate of those slices. The domain
  tables: `store-agent-events.ts` (agent run, messages, tool calls, approvals),
  `store-content-events.ts` (content / library / settings / window / notification,
  workspace / session-restore / reset), `store-auth-events.ts` (the six
  `auth.login.*` events; terminal ones guarded by `loginId`).
  UIStore `implements` the aggregate and passes itself, so handlers read live
  state. `set` / `setAgent` / `finalized` are public only because those modules
  live outside the class — treat them as store-internal.
- `store-snapshot.ts` — `snapshotPatch(prev, snap)`: the authoritative snapshot
  expressed as a pure patch. Focus ids are reconciled against the snapshot's own
  lists (a stale id would block auto-focus forever) and a content pin survives
  only while its document does.
- `store-streams.ts` — `applyStreamPayload(ctx, name, payload)` applies the
  cumulative payloads once `bufferStream` has coalesced them per
  `requestAnimationFrame`. The module declares its own `StreamCtx` (`state`,
  `setAgent`, `finalized`). Both branches tolerate landing after the finalizing
  event (never reviving a terminal status or a finalized message id).
- Does NOT own domain truth; derives UI state from backend messages.

### app.tsx (`frontend/src/app.tsx`)
Bootstrapper:
1. Connects to backend (buffers events until snapshot lands).
2. Sends `session.restore`.
3. Gets initial snapshot.
4. Flushes buffered events.

**No "booted" ref guard** — React StrictMode in dev intentionally remounts
effects. Cleanup must fully undo setup; setup must be safe to run twice.

### Components (`frontend/src/components/`)
- **header.tsx** — agent name (rename), agents/sessions picker button, new-session button, workspace picker, settings gear.
- **agent-picker/** — agent/session browser modal (`index.tsx` with `agent-list.tsx`,
  `session-list.tsx`, `system-prompt-section.tsx`): agents left, sessions right, new-agent +
  new-session actions. `agent-picker.tsx` is a re-export shim, so
  `./components/agent-picker` resolves to the directory.
- **chat.tsx** — unified railed timeline: messages + tool calls, sticky
  latest user prompt, inline approval cards, and live/folded thinking. It keeps
  only the wiring (timeline build, rail measurement, auto-follow, prompt pin) and
  composes `chat/`: `chat-list.tsx` (the scroller, rows, rail overlay, approval cards,
  busy hint), `chat-form.tsx` (the input), the row components, and `chat-utils.ts`
  (`buildRailRows`, `isNearBottom`, thinking-duration formatting).
- **content-modal.tsx** — the content modal's precedence and header line only: which view
  wins (focused tool > pinned diff > pinned/latest content > empty, via
  `resolvePanelView`; approvals are chat-only and never occupy the modal) and the dot/file/status it prints
  (`panel-header.ts`). Every view lives in `content/`: `tool-call-view.tsx` (what/why/steps/command), `html-preview.tsx`,
  `empty-panel.tsx`, `content-picker.tsx` (the library dropdown), `diff-view.tsx`, and the shared `Field`/`Prose`/`Meta` blocks in `fields.tsx`.
- **settings-modal.tsx** — sidebar shell: **Provider** (default), **Bash / CLI**,
  and **Updates** panes; defaults back to Provider on each open.
- **provider/** — the structured provider UI, split out of the old single
  provider panel: `provider-panel.tsx` composes `provider-select.tsx`,
  `credential-card.tsx` (status chip, sign-out, OAuth sign-in, API-key entry),
  `model-select.tsx` (`auth.models`) and `apply-footer.tsx`, plus the login-flow
  pieces (`login-flow-card.tsx`, `login-prompt-form.tsx`, `login-step-line.tsx`,
  `login-outcome.tsx`) for the in-flight sign-in card that renders the
  `auth.login.*` events (device code / auth URL / prompt forms,
  submit/skip/cancel, outcome banner). Shared state lives in
  `use-provider-auth.ts` (status + models fetch, the selection tracked across both
  dropdowns); the Apply round-trip is `apply-provider-model.ts`, which calls
  `configuration.select` with the literal provider and model refs.
- **bash-cli-panel.tsx** — structured saved-whitelist editing plus a read-only
  list of runtime-only `COCONUT_BASH_WHITELIST` entries.
- **provider-model-picker.tsx** — header chip showing the live session's
  `<provider> / <model>`; each half is a quick picker (signed-in providers
  + "Manage providers…" / the provider's models) that applies via
  `configuration.select`. Driven by `auth.status` (`use-auth-status.ts` hook: fetches
  once, refetches on `settings.changed`), so it tracks the live session.
  Model refs are normalized by `model-ref.ts` (strip provider prefix /
  `:thinking` suffix; friendly display names).
- **header.tsx** renders the picker (`provider-model-picker.tsx`) next to the
  settings gear.
- **Layout** — `app.tsx` stacks the header over a full-width `chat.tsx`; the
  content modal, settings modal, and agent picker float over the chat (no
  resizable column split).
- **markdown.tsx** — react-markdown renderer for content docs.

---

## Testing

```bash
go test ./...                       # Go unit + fakepi integration
cd frontend && npx vitest run       # UI store tests
```

- Go tests live alongside their code (`*_test.go`).
- `internal/sidecarbuild` runs `scripts/build-sidecar.sh` against a throwaway
  repo root with stub npm/bun on PATH. It pins the contract that an existing
  `pi-pkg/node_modules` tree is never bundled: the install always runs, and
  the tree that ends up staged is the version the lockfile pins.
- `internal/core/engine_test.go` exercises the full backend pipeline using
  fakepi: workspace set → prompt → streaming → approval → completion →
  snapshot verification. Also tests sequence monotonicity.
- Frontend store tests use Vitest: `store.test.ts` covers the store end-to-end
  (snapshot application, event ordering, seq-gap recovery, stream coalescing,
  approval state transitions); `store-snapshot.test.ts` and `store-streams.test.ts`
  cover the extracted pure/helper modules directly — focus reconciliation and
  pin survival, and the races where an unsequenced stream flushes after the
  finalizing event.
- The extracted store modules (`store-snapshot.ts`, `store-streams.ts`, the
  handler tables) take a per-domain context slice or plain args, so new logic
  there is unit-testable without a store round-trip.
- `testdata/scenarios/*.json` drive fakepi for integration scenarios.

### Writing a fakepi scenario
See `cmd/fakepi/README.md`. The approval wire contract:
1. pi emits `tool_execution_start` → `extension_ui_request` (title
   `coconut://propose_edit` / `coconut://bash`, message is a JSON **string**)
2. Client answers `extension_ui_response` (`confirmed: true` or
   `cancelled: true`)
3. pi emits `tool_execution_end`

Scenario steps: `waitFor` (block on command match), `emit` (write event),
`waitForResponse` (block on approval response), `emitIf` (conditional emit
by response). Steps execute concurrently with command dispatch.

---

## Environment variables

| Variable | Purpose |
|---|---|
| `COCONUT_PI_BINARY` | Override the sidecar binary path (dev/fakepi) |
| `COCONUT_LOGIN_HELPER` | Override the coconut-login helper binary path (dev/tests) |
| `COCONUT_PI_SCENARIO` | Path to a fakepi scenario JSON |
| `COCONUT_CONFIG_DIR` | Override the app config directory |
| `COCONUT_EXTENSION` | Override the pi extension path |
| `COCONUT_BASH_WHITELIST` | Extra comma-separated bash whitelist prefixes |
| `PI_CODING_AGENT_DIR` | Set by backend — isolated pi config dir |
| `PI_SKIP_VERSION_CHECK` | Set by backend |
| `PI_TELEMETRY` | Set by backend |

---

## Building and packaging

```bash
# Frontend build (needed before Go embed)
cd frontend && bun run build

# macOS package (self-contained app bundle)
scripts/package.sh
open build/bin/coconut.app
```

The packaged app bundles: the Go binary, the embedded `frontend/dist`,
the pi sidecar (single ~70MB binary in `build/sidecar/`), and the
coconut extension (`pi-extension/coconut.ts`).

### The sidecar version is pinned in the repo

`scripts/build-sidecar.sh` reads pi from `pi-pkg/node_modules/`, which
`npm ci` re-materializes from the committed `pi-pkg/package.json` +
`pi-pkg/package-lock.json` on **every** build. **The current pin is
`@earendil-works/pi-coding-agent` 1.12.0** (exact, no range), so the version
that gets bundled is a property of the repo and not of the build machine.

Nobody on the machine can silently substitute a different version:

- there is no global-install fallback, and
- the script never reuses an existing `node_modules` tree. It runs `npm ci`
  unconditionally (which deletes the tree and installs exactly what the
  lockfile names, transitive dependencies included) and then re-reads the
  installed version and fails the build if it is not the version the
  committed lockfile pins. A leftover tree from before a lockfile update
  therefore stops the build instead of being bundled.

```bash
npm ci --prefix pi-pkg           # materialize the locked tree (the script does this for you)
scripts/build-sidecar.sh         # bundle the pinned 1.12.0
```

A positional argument (`scripts/build-sidecar.sh <pi-package-dir>`) is an
explicit override for testing a version other than the pin. It is used exactly
as given: no install runs and no version check applies.

To move the sidecar to a new version, edit `pi-pkg/package.json` and refresh
the lockfile with `npm install` in `pi-pkg/` — both files are tracked.
`internal/sidecarbuild` holds the tests for this contract: they run the build
script against a throwaway repo root with a stale tree pre-installed, and check
that the pinned version is what ends up in the bundle.

**The sidecar must be compiled from pi's bun entry (`dist/bun/cli.js`)**,
not the node entry (`dist/cli.js`): pi lazy-loads its OAuth flow modules
and the bun entry is what registers them for the compiled binary. With the
node entry, OAuth credentials in `auth.json` are silently unusable in the
binary (env-var API keys still work). `scripts/build-sidecar.sh` handles
this — don't "simplify" it back.

---

## Style notes

- **Go**: standard formatting (`gofmt`/`goimports`). Actor-only state
  (`domainState` in `state.go`) accessed without locks. Public methods that
  send to `inbox` are safe from any goroutine.
- **TypeScript/React**: Tailwind for styling. Components use `useUIState`
  selectors — never subscribe to raw backend events as state sources.
- **File size and complexity** (`frontend/eslint.config.js`, the ESLint 10 flat config): frontend files cap at
  200 significant lines, functions at cyclomatic complexity 10. When a file hits
  the cap, split it along a real seam — a state hook, an orchestrator plus
  pieces, or a pure helper module — instead of adding an exemption; the store,
  `chat/` and `provider/` splits are the pattern. Two overrides exist by design:
  test files are exempt from `max-lines` (a case table belongs in one file), and
  `protocol.ts` is raised to 400 because it mirrors the Go protocol rather than
  implementing application logic.
- **protocol.ts** is a **manual mirror** of `internal/protocol/protocol.go`.
  When you add a constant or type in one, update the other.