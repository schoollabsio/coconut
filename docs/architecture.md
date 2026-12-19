# Coconut Architecture

Coconut is a desktop coding-agent app. A `pi` sidecar process runs the agent
loop; a Go backend owns domain state and bridges the UI; a React frontend
renders an event-driven chat timeline and a content modal.

## High-Level Diagram

```mermaid
flowchart LR
    subgraph Frontend["React Frontend (frontend/)"]
        UI["Components<br/>Chat · ContentModal · SettingsModal"]
        Store["UI Store<br/>store.ts, store-events.ts, ..."]
        BackendTS["backend.ts<br/>Command / Snapshot client"]
        UI --> Store --> BackendTS
    end

    subgraph Backend["Go Backend (app.go, internal/)"]
        App["App (Wails-bound facade)<br/>Command · RequestSnapshot · NewWindow"]
        Engine["core.Engine<br/>domain state · seq · snapshots"]
        Adapter["piadapter<br/>pi sidecar lifecycle"]
        Login["pilogin<br/>login helper lifecycle"]
        Protocol["protocol<br/>envelopes: command / event / snapshot"]
        App --> Engine
        Engine --> Adapter
        Engine --> Login
        Engine --> Protocol
    end

    subgraph Sidecar["pi Sidecar (--mode rpc)"]
        Pi["pi agent loop"]
        Ext["pi-extension/coconut.ts<br/>propose_edit · show_content · bash gating"]
        Pi --- Ext
    end

    subgraph LoginHelper["Login Helper (pi-login/helper.ts → coconut-login)"]
        Helper["JSONL driver over pi ModelRuntime<br/>OAuth handshakes · API-key storage"]
    end

    BackendTS -- "Wails IPC<br/>JSON envelopes" --> App
    App -- "Wails events / responses" --> BackendTS
    Adapter -- "JSONL RPC (stdin/stdout)" --> Pi
    Login -- "JSONL (one process per op)" --> Helper
```

## ASCII Overview

```
┌──────────────┐   JSONL RPC   ┌───────────────────┐   Wails IPC   ┌──────────────┐
│ pi sidecar   │ ◄───────────► │ Go backend        │ ◄───────────► │ React UI     │
│ (agent loop) │               │ app.go +          │               │ UI store +   │
│ + coconut.ts │               │ internal/core     │               │ components   │
└──────────────┘               │ (actor, seq,      │               └──────────────┘
                               │  snapshots)       │
                               │  spawns ──► login helper (on demand)            │
                               └───────────────────┘
```

## Component Responsibilities

### React Frontend (`frontend/`)
- Event-driven UI; owns transient UI state in the store (`src/store*.ts`).
- Sends commands and requests snapshots through `src/backend.ts` over Wails IPC.
- Chat timeline plus a content modal (`components/content-modal.tsx`) that
  floats over the chat, plus a settings modal (Provider pane split across
  `components/provider/*`, with the Advanced raw-YAML pane as the escape hatch).

### Go Backend (`app.go`, `internal/`)
- `app.go` — Wails-bound facade and multi-window manager. Protocol-pure bound
  surface: `Command`, `RequestSnapshot`, `NewWindow`. Each window owns its own
  `core.Engine` (own sidecar, seq space, event channel).
- `internal/core` — domain state, event normalization (`normalize.go`), global
  `seq` sequencing, snapshots, agents, settings, content library, approvals.
- `internal/piadapter` — launches and talks to the `pi` sidecar over JSONL RPC.
- `internal/pilogin` — owns the login-helper process lifecycle (one process
  per OAuth / API-key operation).
- `internal/protocol` — command / event / snapshot JSON envelopes.
- `cmd/fakepi` — scripted fake sidecar for token-free development and tests.

### pi Sidecar (`pi-extension/coconut.ts`)
- The real `pi` agent in `--mode rpc` with an isolated config dir.
- The `coconut.ts` extension registers `propose_edit` / `show_content` tools
  and gates bash commands behind approvals (with a whitelist).
- Appends per-agent system prompts (`.coconut/agents/<slug>/system-prompt.md`)
  on every run.

### Login Helper (`pi-login/helper.ts`, compiled to `coconut-login`)
- Small JSONL driver over pi's `ModelRuntime`; performs provider OAuth
  handshakes and API-key storage because pi's RPC mode has no login command.
- Spawned on demand by the Go backend; credentials land in pi's credential
  store (`auth.json`), never in `settings.yaml`.

## Data Flow

1. **User action** → React dispatches a command via `backend.ts`.
2. **Wails IPC** → `App.Command(ctx, reqJSON)` decodes the envelope.
3. **Engine** (`internal/core`) validates, mutates domain state, assigns the
   next global `seq`, and forwards agent work to the pi sidecar via
   `piadapter`.
4. **Sidecar events** stream back as JSONL, are normalized, sequenced, and
   persisted into the engine's state.
5. **Events + snapshots** flow to the frontend over Wails IPC; the UI store
   applies them and React re-renders.
6. **Approvals**: sidecar tool calls that need approval (edits, bash) block
   until the UI sends an approval response back through the same path.

## Per-Agent State

Each agent keeps its data under `.coconut/agents/<slug>/`:
- `system-prompt.md` — custom instructions appended on every run.
- `content/` — persisted `show_content` documents, shared across the agent's
  sessions.
