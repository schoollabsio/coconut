# Coconut Vocabulary

Canonical definitions for Coconut's core-concept proper nouns. Keep this
document in sync with the code and docs: whenever a change introduces, renames,
or redefines a core concept, update the matching entry here (see the note in
[`agents.md`](../agents.md), Coconut's AGENTS entry point).

When in doubt about whether a term is a "core concept", prefer including it
with a short definition over omitting it.

## The agent and its wrapper

- **`pi`** — the underlying open-source coding agent that Coconut wraps. Coconut
  runs `pi` in `--mode rpc` and drives it over JSONL.
- **pi sidecar** — the running `pi` process (`--mode rpc`) launched by the Go
  backend with an isolated config dir. It owns the real agent loop and hosts
  the coconut extension.
- **coconut extension** (`pi-extension/coconut.ts`) — the `pi` extension
  registered by the sidecar. It exposes the `propose_edit` / `show_content`
  tools and gates `bash` commands behind approvals (with a whitelist).
- **fakepi** (`cmd/fakepi`) — a scripted stand-in for the `pi` sidecar. Used for
  token-free development and tests via `.json` scenario files in
  `testdata/scenarios/`.

## Tools

- **`propose_edit`** — a tool registered by the coconut extension. The agent
  calls it to request a file edit; the call is blocked until a human approves it.
- **`show_content`** — a tool registered by the coconut extension. The agent
  calls it to render an agent-output document into the content modal and
  persist it to the content library.

## Backend

- **Go backend** — the Wails desktop app backend (`app.go`, `internal/`). It
  owns domain state, normalizes pi events, sequences everything, serves
  snapshots, bridges approvals, and owns the login-helper lifecycle.
- **Engine** (`internal/core/engine.go`) — the single-writer actor that owns
  domain state. It validates commands, mutates state, assigns the next global
  `seq`, forwards agent work to the sidecar, and persists events and snapshots.
- **`seq`** — the global sequence number the Engine assigns to every command,
  event, and snapshot. Sequencing is done by the single-writer actor, so `seq`
  gives a total order across everything.
- **snapshot** — a serialized, point-in-time copy of Engine domain state, served
  to the frontend on connect and on demand so a fresh window can catch up
  without replaying history.
- **protocol (envelope)** — the JSON envelope types shared between the Go backend
  and the frontend (`internal/protocol`): command, event, and snapshot.
- **Wails IPC** — the transport (JSON envelopes over Wails) that carries commands
  from the frontend to the backend and events/snapshots back.

## Auth

- **login helper** (`pi-login/helper.ts`, compiled to `coconut-login`) — a small
  JSONL driver over pi's `ModelRuntime` that performs provider OAuth handshakes
  and API-key storage on the backend's behalf (pi's RPC mode has no login
  command). Spawned on demand, one process per operation. Credentials land in
  pi's credential store (`auth.json`), never in `settings.yaml`.
- **provider** — the AI model provider a user signs in with (e.g. GitHub
  Copilot, using a GitHub Copilot device-code OAuth flow). The header dot shows
  the current provider's credential status at a glance.
- **custom provider** — an endpoint defined under settings.yaml's `providers:`
  map whose id is *not* one of pi's built-in provider ids (a built-in id under
  `providers:` is an endpoint **override**, not a custom provider). Custom
  providers are managed from the Provider panel (Custom providers section):
  base URL, API format, optional token/headers, and model discovery — and they
  appear in the provider pickers alongside signed-in built-ins. Their API key
  deliberately stays in the `providers:` entry (written to pi's models.json),
  not in the credential store.
- **model discovery** — the Go backend probe behind
  `custom_provider.discover_models`: `GET {baseUrl}/models` with the bearer
  token for the OpenAI-style formats (`openai-completions`,
  `openai-responses`). Discovered models persist as bare `{ id, reasoning:
  false }` entries; every other API format is manual entry only. The form's
  option sets come from `custom_provider.info` (known APIs, discoverable
  formats, built-in ids).

## Frontend

- **React frontend** (`frontend/`) — the event-driven Wails frontend: a
  full-width chat timeline with a floating content modal
  (`components/content-modal.tsx`) plus a sidebar settings modal.
- **UI store** (`frontend/src/store.ts`) — the single client-side state store.
  It applies events and snapshots and owns transient UI state (including the auth
  slice).
- **timeline rail** — the unified railed timeline of messages and tool calls in
  the chat timeline; each message/tool call is a bullet on the rail.

## Content

- **content modal** (`frontend/src/components/content-modal.tsx`) — the modal
  that floats over the chat timeline and renders the currently referenced
  `show_content` document (or a focused tool call / pinned diff); closed via
  the ✕, backdrop click, or Escape.
- **content library** — every `show_content` document, persisted under
  `.coconut/agents/<slug>/content/` (per agent, shared across its sessions) and
  browsable from the modal header's filterable dropdown, newest first.

## Agents, sessions, and storage

- **agent** — a named persona carrying custom instructions stored at
  `.coconut/agents/<slug>/system-prompt.md`. Each agent appends its system prompt
  to the run on every message.
- **slug** — the short directory identifier for an agent under
  `.coconut/agents/<slug>/`; the agent's data (system prompt, content, sessions)
  lives there.
- **session** — one chat session for an agent. Content is shared across an
  agent's sessions, but each session has its own timeline.

## Approvals

- **approval** — the human-in-the-loop gate. Sidecar tool calls that need
  approval (edits via `propose_edit`, gated `bash`) block in the sidecar until
  the UI sends an approval response back through the same Wails path.
