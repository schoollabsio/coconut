# Vocabulary — Coconut core concepts

This document is the canonical reference for the proper nouns used across
Coconut's docs, code, and discussion. If you introduce, rename, or redefine a
core concept in a change, update this file in the same pass (see `agents.md`).

Definitions describe how the term is used today. The file(s) that implement or
own the concept are named so the reader can trace it.

## Components and processes

| Term | Definition |
|---|---|
| **pi sidecar** | The real `pi` agent in `--mode rpc`, launched by the Go backend with an isolated config dir and the coconut extension. It runs the agent loop and is the only process that executes agent work. Compiled to `coconut-pi` (`build/sidecar/coconut-pi` in dev). |
| **coconut extension** | The extension loaded by the pi sidecar (`pi-extension/coconut.ts`). Registers the `propose_edit` / `show_content` tools, gates bash-like commands behind approvals (with a whitelist), and appends the per-agent system prompt on every run. |
| **login helper** | The headless TypeScript binary (`pi-login/helper.ts`, compiled to `coconut-login`) that performs provider OAuth handshakes and API-key storage on the backend's behalf, because pi's RPC mode has no login command. Spawned on demand, one process per operation, and spoken to over JSONL on stdio. |
| **Go backend** | The native `internal/` Go application (`app.go` + `internal/core`, `internal/piadapter`, `internal/pilogin`, `internal/protocol`). It owns domain state, normalizes pi events, sequences everything with a global `seq`, serves snapshots, and bridges approvals. All domain mutation happens here; the frontend never talks to pi directly. |
| **Engine** | The single-writer actor at the heart of the Go backend (`internal/core`, `core.Engine.Run`). All commands, pi events, and login events are queued to its `inbox` and processed sequentially; it is the only writer of domain state. |
| **piadapter** | The `internal/piadapter` JSONL RPC client that owns the pi sidecar process lifecycle: launch, command/response correlation, and the raw event stream. It deliberately knows nothing about coconut's domain — normalization lives in `internal/core`. |
| **pilogin** | The `internal/pilogin` client that owns the login-helper process lifecycle (spawn, command/response correlation by type name, pump events back into the engine). |
| **protocol** | The shared JSON envelope types in `internal/protocol/protocol.go` (and the manually mirrored `frontend/src/protocol.ts`): command, event, stream, and snapshot envelopes. Commands go frontend → backend; events and streams flow backend → frontend. |
| **React frontend** | The `frontend/` app (React + TypeScript + Vite + Tailwind, rendered in the Wails webview). Event-driven UI: two-panel layout (chat timeline, content panel), resizable/collapsible, plus a sidebar settings modal (structured Provider panel + raw YAML Advanced pane). Owns only transient UI state. |
| **UI store** | The client-side state store in the frontend (`frontend/src/store.ts` plus `store*.ts` helpers). A framework-free class with a React binding via `useSyncExternalStore`; it keeps only sequencing, stream buffering, and local UI setters — domain mutation lives in the handler tables. |
| **BackendClient** | The `frontend/src/backend.ts` module that wires Wails bindings: `command()` → `window.go.main.App.Command`, `requestSnapshot()` → `RequestSnapshot`, `onMessage()` → `window.runtime.EventsOn("backend", ...)`. |
| **Wails** | The desktop framework used to ship the app (wails **v3**, installed as `wails3`). The app uses Wails IPC for frontend ↔ backend messaging and a per-window `core.Engine` for each window. |
| **fakepi** | The scripted, wire-compatible stand-in for `pi --mode rpc` (`cmd/fakepi`) used for token-free development and tests. Driven by JSON scenario files under `testdata/scenarios/`. |

## State, sequencing, and persistence

| Term | Definition |
|---|---|
| **workspace** | The folder the agent works in, chosen by the user in the app. Agent state lives under `.coconut/` inside the workspace. |
| **agent** | A persistent, workspace-scoped identity (`<workspace>/.coconut/agents/<agent-slug>/`) that owns pi sessions and an optional per-agent system prompt. |
| **session** | A single pi transcript owned by an agent, stored as `<workspace>/.coconut/agents/<agent-slug>/sessions/<timestamp>_<uuid>.jsonl`. |
| **slug** | The stable, directory-safe identity slug derived from an agent's name (`Frontend Agent` → `frontend-agent`). |
| **per-agent system prompt** | Custom instructions stored at `.coconut/agents/<slug>/system-prompt.md`, appended to the system prompt on every run so saving applies to the next message without a restart. |
| **content library** | The set of every `show_content` document persisted under `.coconut/agents/<slug>/content/` (per agent, shared across its sessions), browsable from the content panel's filterable dropdown, newest first — even while an approval is pending. |
| **seq** | The monotonically increasing global sequence number assigned by the backend to every event. The frontend detects gaps (`ev.seq !== lastBackendSeq + 1`) and resyncs via snapshot. |
| **snapshot** | A complete or partial backend state payload (`{type: "snapshot", seq, state}`) used for initial load and seq-gap resync; it replaces backend-derived frontend state. |
| **settings.yaml** | The user-editable YAML settings file owned by the backend (parsing, validation, `providers:` → `models.json` translation, and migration). Not where credentials live. |
| **models.json** | pi's generated models config, derived from `settings.yaml`'s `providers:` entries. Built-in provider API keys are sent via env, never written to files. |
| **auth.json** | pi's credential store, written by the login helper (0600, file-locked). Provider credentials land here, never in `settings.yaml`. |
| **isolated config dir** | The per-app pi config directory used at runtime (`PI_CODING_AGENT_DIR`), so the sidecar never touches the user's real pi configuration. |
| **Wails IPC** | The JSON-envelope bridge between the React frontend and the Go backend (`Command` / `RequestSnapshot` / events). The only communication path between the two. |

## Approvals

| Term | Definition |
|---|---|
| **approval** | A gated tool call (`propose_edit` or a bash-like command) that blocks until the user approves or dismisses it. Approvals are chat-first: they live in the chat timeline and never occupy the content panel. |
| **approval kind** | The gated tool kind, currently `propose_edit` (path edits with what/why/steps/diff) or `bash` (a shell command with what/why/steps). |
| **approval decision** | The user's response to an approval: `allow` (approve) or `dismiss` (skip — the agent is told in chat, not retried automatically). |
| **approval card** | The in-chat card (`ApprovalCardRow`) that renders an approval request: What/Why, the steps breakdown, and the Approve/Dismiss row. |
| **whitelist** | The built-in list of bash-like command prefixes (e.g. `ls`, `grep`, `cat`, `git status`) that run without approval, plus extras from `COCONUT_BASH_WHITELIST`. Whitelisted commands are risk-reduced, not risk-free — the human approver remains the boundary. |

## Edits, content, and the UI

| Term | Definition |
|---|---|
| **propose_edit** | The pi tool (registered by the coconut extension) that is the **only** file-modification channel — built-in `edit`/`write` tools are not available. Edits address lines by **hash** (`{ hash, newText }`), with `endHash` for inclusive ranges and `insert` (`"before"` / `"after"`) for adding lines beside the anchor. Legacy exact-match `oldText` edits remain supported; all edits apply sequentially. |
| **hashline** | A short digest of a line's content (e.g. `a3kf`), printed in front of every line by `read`. Used as the anchor for `propose_edit`, so a stale or ambiguous hash errors instead of guessing. Mirrored in `pi-extension/hashline.ts` and `internal/core/hashline.go`, pinned by `testdata/hashline_golden.json`. |
| **show_content** | The pi tool (registered by the coconut extension) that publishes an agent output document into the content panel. Mode A (`path` + `content`) renders the composed document; mode B (`file`) re-reads the file off disk relative to the workspace. The document also persists into the content library. |
| **chat timeline** | The unified, railed timeline of messages and tool calls rendered by the React frontend (`Chat.tsx` → `chat/`), including the sticky latest user prompt, inline approval cards, and live/folded thinking. |
| **rail** | The measured SVG spine with bullets alongside the chat timeline, derived from row geometry (`railGeometry.ts`); it links each row to its neighbours. |
| **content panel** | The fenced panel next to the chat timeline that renders the winning view (focused tool → pinned diff → pinned/latest content → empty, via `resolvePanelView`). Approvals are chat-only and never occupy the panel. |

## Protocol envelopes

| Term | Definition |
|---|---|
| **Command** | A request to perform an action, frontend → backend (e.g. `agent.start`), answered by a `CommandResponse`. |
| **Event** | A sequenced fact that occurred, backend → frontend (e.g. `agent.tool.completed`), carrying a global `seq` and delivered in order. |
| **Stream** | An unsequenced, cumulative payload (latest-wins per stream, coalesced and flushed ~12ms): currently `agent.token` (cumulative text of the in-flight assistant message) and `agent.tool.output` (cumulative partial tool output). |
