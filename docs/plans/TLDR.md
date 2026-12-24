# Coconut — TL;DR

## What is it?

A desktop coding-agent app: chat with an AI agent that works in a folder you
choose, watch its unified railed timeline of messages and tool calls, and
**approve every file edit before it lands**. Agent output documents render
into a fenced content panel.

## How it works

```
┌──────────────┐   JSONL RPC   ┌───────────────┐   Wails IPC   ┌──────────┐
│ pi sidecar   │ ◄───────────► │ Go backend    │ ◄───────────► │ React UI │
│ (agent loop) │               │ (single-writer│               │          │
│ + coconut.ts │               │  actor)       │               │          │
└──────────────┘               └───────────────┘               └──────────┘
                                    │ spawns on demand
                                    ▼
                              coconut-login helper
```

- **pi sidecar** — the real `pi` agent in `--mode rpc`, launched with an
  isolated config dir plus the `pi-extension/coconut.ts` extension, which
  registers `propose_edit` / `show_content` tools and gates bash commands
  behind approvals (with a whitelist).
- **Go backend** (`internal/core`, `internal/piadapter`, `internal/pilogin`) —
  the single source of truth: owns domain state, normalizes pi events,
  sequences everything with a global `seq`, serves snapshots, bridges
  approvals, and owns the sidecar + login-helper lifecycle. All mutation
  happens on one actor goroutine.
- **login helper** (`pi-login/helper.ts` → `coconut-login`) — a small
  JSONL-over-stdio driver over pi's `ModelRuntime` SDK that performs provider
  OAuth sign-in, API-key storage and credential status, since pi's RPC mode
  has no login command. Spawned on demand; secrets never leave Go↔helper.
- **React frontend** (`frontend/`) — event-driven, two-panel UI: a chat
  timeline (messages, tool calls, inline approvals, streaming text) and a
  content panel (approvals with diffs, rendered docs, library). Settings live
  in a sidebar modal (structured Provider, Bash / CLI, and Updates panels).

## Key principles

- **Approval-gated editing** — `propose_edit` is the *only* file-modification
  channel; edits address lines by hash (`read` prints a short digest per
  line), mirrored between `pi-extension/hashline.ts` and
  `internal/core/hashline.go`.
- **Go owns domain truth** — the UI never talks to pi directly; streams are
  cumulative and self-healing if dropped.
- **Global `seq`** — the frontend detects gaps and resyncs via snapshot.
- **Per-agent state** — workspace-scoped agents
  (`<workspace>/.coconut/agents/<slug>/`) each own a run of pi sessions,
  optional system prompt, and a content library; sessions are browsable and
  restorable.

## Development

```bash
# Token-free dev against the scripted fakepi:
go build -o build/bin/fakepi ./cmd/fakepi
export COCONUT_PI_BINARY="$PWD/build/bin/fakepi"
export COCONUT_PI_SCENARIO="$PWD/testdata/scenarios/todo-app.json"
wails3 dev

# Real pi:
# unset the two exports above and run scripts/build-sidecar.sh first, then:
wails3 dev

# Test
go test ./...                      # backend + fakepi integration
cd frontend && npx vitest run      # UI store tests

# Package (macOS)
scripts/package.sh
```

Requires Go ≥ 1.24, Node ≥ 20, Bun, and the wails **v3** CLI (`wails3`).

## Layout

- `internal/core/` — Engine (actor loop), commands, normalize, state,
  sidecar lifecycle, settings, diff, hashline
- `internal/piadapter/` — JSONL RPC client + sidecar process lifecycle
- `internal/pilogin/` — login-helper client (type-routed JSONL)
- `internal/protocol/` — shared Go↔frontend message types (manually mirrored
  in `frontend/src/protocol.ts`)
- `frontend/` — React + TypeScript + Vite + Tailwind
- `pi-extension/` — approval-gated tools + hashline (TS)
- `pi-login/` — login helper source
- `cmd/fakepi/` + `testdata/scenarios/` — scripted pi stand-in for
  token-free dev/tests
