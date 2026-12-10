# Chat-first approvals — granular build plan

**Status:** shipped. Notes: tool output is now threaded and shown (see Phase I below). The live `agent.tool.output` stream is still emitted but has no frontend consumer (the final output snapshots through the call). C2 (parity test) not added — none existed and the Go ↔ TS mirror is still manual. Render-level component coverage is manual; state-level coverage is automated.
**Goal:** approvals live only in the main chat; panel never shows approval UI (except a pinned full-diff view); why becomes a visible chat line; bash + file edits gain agent-written step-by-step breakdowns; the full diff is behind a "view diff" link leading to a pinned diff view.

**Decisions confirmed:**
1. Diff pin — cleared on new agent / session reset.
2. `steps` — min 1, no max (for now).
3. New `dismissed` tool status, backend-stamped and preserved through `tool_execution_end`, carried in snapshots.
4. This plan persisted in the repo (`docs/plans/chat-first-approvals-plan.md`).

## Scope & locked decisions (from the approved mockup)

D1 agent-written `steps: string[]` only — no deterministic command parsing (raw command/diff stay as ground truth).
D2 steps **required** on gated tools (`run`, `propose_edit`), mirroring `what`/`why`.
D3 panel keeps **zero approval involvement** — no What/Why/steps/approve/dismiss, no pending counts, no auto-focus. Exception: the pinned full-diff view, plus the (kept) focused tool-call view.
✕ dismiss button, top-right of the panel header (rightmost end of the line), only for non-document views (tool-call detail, pinned diff). Documents in the picker take no ✕ — pin/unpin stays in the picker.
D4 file edits → dedicated full-diff view, opened via "view diff" link (persistent on the pending card; hover-reveal on resolved rows).
D5 resolved approvals = plain two-line tool rows (label + why; no badge); red rail node when dismissed; steps pending-only; hover on a resolved row reveals the view-diff link (files only, not bash). Clicking a completed tool call → tool-call view (everything except the full diff; full diff stays reachable via the link).
D6 bash = agent-written steps + raw command verbatim; no segment split.
D7 steps only on gated tools (`run`, `propose_edit`); ungated tools keep what + why.
D8 auto-approve unchanged — countdown strip stays on the chat card; view-diff links work during countdown.

## Phases at a glance

- **A** Extension wire — steps in schema + message (2 files)
- **B** Backend (Go) — steps threading + dismissed status (6 files)
- **C** Frontend protocol mirror (1 file)
- **D** Chat — card, rows, markers (1 file touched + 1 new)
- **E** Panel — precedence, ✕, new views (≈ 8 files)
- **F** Chat focus / pin / store wiring (≈ 6 files)
- **G** Tests — Go + Vitest (≈ 10 test files)
- **H** Docs + verification

---

## Phase A — Extension wire (`pi-extension/coconut.ts`)

- [x] **A1.** Add `steps` to `ProposeEditParamsSchema` and `RunParamsSchema` — `z.array(z.string())`, min 1, no max.
- [x] **A2.** In both `ctx.ui.confirm` message encoders, add `steps` to the stringified JSON payload.
- [x] **A3.** Keep the wire contract otherwise unchanged: title (`coconut://propose_edit` / `coconut://run`), message shape, 60s timeout. No new tool kinds.
- [x] **A4.** Update the file's JSDoc — the confirm payload now carries `steps`.

---

## Phase B — Backend Go

- [x] **B1. `internal/protocol/protocol.go`**
  - [ ] Add `Steps []string \`json:"steps,omitempty"\`` to `ToolCall` and to `ApprovalRequest`.
  - [ ] Add `ToolDismissed = "dismissed"` status constant (+ mirror in protocol.ts in phase C).
- [x] **B2. `internal/core/state.go`**
  - [ ] `toolStartInfo` gains `Steps []string`.
  - [ ] Track dismissed tool calls (`dismissedToolCalls map[string]bool`) so the dismissal survives the later `tool_execution_end`.
- [x] **B3. `internal/core/normalize.go`**
  - [ ] Capture `steps` in `tool_execution_start` (generic — any tool with `steps` in args); weave `Steps` into the constructed `protocol.ToolCall` (same pattern as `What`/`Why`).
  - [ ] `bridgeProposeEdit` / `bridgeRunApproval`: parse `steps` from the confirm message JSON; weave into the constructed `protocol.ApprovalRequest` and into the bound tool call (`call.Steps`).
  - [ ] `tool_execution_end`: preserve the `dismissed` status for a tool call that was dismiss-stamped before ending (do not overwrite with `done`).
- [x] **B4. `internal/core/sidecar.go`** — `extractToolArgs` also captures `steps` (session-restore path).
- [x] **B5. `internal/core/commands.go`** — `cmdApprovalRespond`: on `decision == dismiss`, stamp the bound tool call `Status = ToolDismissed` (+ record it so normalize keeps it).
- [x] **B6. `internal/core/state.go`** — state-reset path clears `dismissedToolCalls`.

---

## Phase C — Frontend protocol mirror (`frontend/src/protocol.ts`)

- [x] C1. Mirror `ToolCall.Steps`, `ApprovalRequest.Steps`, add `'dismissed'` to `ToolCallStatus`. Keep Go ↔ TS in sync manually (existing convention).
- [ ] C2. Check whether a parity test exists; if not, add a lightweight one (constants + struct field tags).

---

## Phase D — Chat (frontend)

- [x] **D1. `components/chat/approval-card-row.tsx`** (pending card)
  - [ ] Render numbered steps list (agent-written, pending only).
  - [ ] Bash cards: raw command verbatim under the steps (no segment split).
  - [ ] File-edit cards: persistent "view diff ⤢" link (not hover-reveal — D4).
  - [ ] Bash cards: no view-diff link (files only).
  - [ ] Countdown strip (`ApprovalClock`) unchanged (D8); Approve/Dismiss buttons unchanged.
  - [ ] Click on the card body focuses the approval (⌘⏎ target + chat ring) — unchanged.
- [x] **D2. `components/chat/tool-row.tsx`** (resolved rows)
  - [ ] Two lines: label/what + dim why on the second line (no badge — D5).
  - [ ] `status: 'dismissed'` renders the red rail marker + row with why (still plain, no badge).
  - [ ] Hover reveals "view diff ⤢" at the bottom — edits only (not bash), resolved rows only.
  - [ ] Click focuses the tool call (panel) — unchanged.
- [x] **D3. `components/chat/rail-marker.tsx`** — `dismissed` → red marker.
- [x] **D4. `components/chat/chat-list.tsx`** — thread `steps` + kind/path through to `ApprovalCardRow` (and pass `status` so the card's resolved-vs-pending rendering is driven correctly).
- [x] **D5. `components/chat/tool-status.ts`** — status text: `dismissed` → "dismissed".

---

## Phase E — Panel (frontend)

- [x] **E1. `panel-view.ts`**
  - [ ] Remove the approval tier; remove the pending-approval fallback tier.
  - [ ] Add a pinned-diff tier (D4).
  - [ ] Precedence: **focused tool → pinned diff → pinned content → content → empty**.
- [x] **E2. `store-state.ts` / `store.ts` / `store-snapshot.ts`**
  - [ ] New state: `diffPin: { id: string; title: string; path: string; diff: string } | null` — copied at pin time (survives resync; local to the UI).
  - [ ] New setters: `setDiffPin(p)` / `clearDiffPin()`.
  - [ ] `focusToolCall` — **do not** clear `contentPinned` (pin survives to restore on ✕ — D3).
  - [ ] `focusApproval(null)` / `focusToolCall(null)` — leave the diff pin alone.
  - [ ] `snapshotPatch` — diff pin survives resync; keep existing focus/pin reconciliation.
  - [ ] Session reset / `setAgent` paths — **clear the diff pin** (confirmed: cleared on new agent).
- [x] **E3. `components/content-panel.tsx`**
  - [ ] Remove the approval branch + `PendingChip` + `ApprovalView` import/usage.
  - [ ] Header: for tool and diff views — ✕ dismiss button at the rightmost end of the line (right before the picker, i.e. inside the header); documents take no ✕ (picker unchanged).
  - [ ] ✕ behavior: clear `focusedToolCallId` + `diffPin`, un-highlight the chat row (`focusedApprovalId`/`focusedToolCallId` → null), restore the baseline (pinned content → latest content → empty).
- [x] **E4. `components/content/tool-call-view.tsx`** — keep + extend: what, why, steps, command (bash), output (final result text, capped), muted diff hint for edits ("full diff available — pin it via the tool call"). Never renders the full diff. (Originally shipped without output; threaded in Phase I below.)
- [x] **E5. `components/content/diff-view.tsx`** — unchanged rendering; now reached via `kind: 'diff'` + the pin.
- [x] **E6. `components/content/panel-header.ts`** — header line per view kind (tool / diff / content / empty); remove approval cases; document + pinned-content views show picker, tool/diff views show ✕.
- [x] **E7. Delete** `ApprovalView.tsx` and `PendingChip.tsx` (+ any test files that import them — move their cases to the surviving tests).
- [x] **E8. `components/content/empty-panel.tsx`** — keep as-is; empty state now covers "no content, no focus, no pin".

---

## Phase F — Chat focus / pin wiring

- [x] **F1. `store-agent-events.ts`**
  - [ ] `AgentApprovalRequested` — **stop auto-focusing** (no focusedApprovalId auto-set, no contentPinned clearing, no focusedToolCallId clear). Keep the pendingApprovals list + tool-call pairing.
  - [ ] `AgentApprovalResolved` — unchanged (status → reasoning; keep focus if the user had it).
- [x] **F2. `approval-actions.ts`** — ⌘⏎ targeting unchanged (focused approval); still works when panel free/empty.
- [x] **F3. `store.ts`** — focus-null paths keep the diff pin; `focusToolCall` keeps `contentPinned`.
- [x] **F4. `chat-list.tsx`** — resolved tool rows keep total click-through to `focusToolCall`; remove the "⤢ tool details" hint that duplicates the panel (keep the view-diff link if present).

---

## Phase G — Tests

**Go (`internal/core/…`)**
- [x] G1. Steps threading: tool start → Weave into `ToolCall`; bridge → approval carries steps + bound tool call. Unit-level (normalize) + one scenario-based integration case if cheap.
- [x] G2. Dismissed status: dismiss → call stamped dismissed; following `tool_execution_end` keeps dismissed (not done).
- [x] G3. Snapshot round-trip preserves dismissed status + steps.

**Frontend (`frontend/src/…`, Vitest)**
- [x] G4. `panel-view.test.ts` — new tiers + precedence (focused tool → pinned diff → pinned content → content → empty); approval tier gone.
- [x] G5. `store-snapshot.test.ts` — diff pin survives resync; focus behavior unchanged (approval focus no longer auto-set).
- [ ] G6. **Revised — auto-focus KEPT.** `agent.approval.requested` still auto-focuses the chat ring (the ⌘⏎ target); approvals are chat-only but remain the focus magnet. Render-test note: render-level coverage is manual; state-level coverage is in `store.test.ts`.
- [x] G7. `ApprovalCardRow` — steps render; edit card shows view-diff; bash card shows raw command; no steps on ungated tools.
- [x] G8. `ToolRow` — two-line label + why; dismissed marker; hover reveals view-diff link (edits only).
- [x] G9. `ContentPanel` — ✕ dismiss restores baseline (pinned content → latest content → empty); documents never show ✕; picker unchanged.
- [x] G10. Tool-call view — shows what/why/steps/command; muted diff hint; never the full diff.
- [x] G11. ✕/diff pin — set/clear lifecycle: pin via link → header ✕ → baseline restored.
- [x] G12. Existing `ApprovalView`/`PendingChip` tests — deleted or moved; approval-flow integration test updated (chat-first: no panel approval involvement).

---

## Phase H — Docs & verification

- [x] H1. Update `AGENTS.md` (extension payload shape) + `internal/core/normalize.go`/`state.go` JSDoc.
- [~] H2. `go test ./...` ✔, `cd frontend && npx vitest run` ✔ (234 tests). `cd frontend && bun run build` NOT clean — fails on unresolved pi package (pre-existing environment gap, unrelated to this change).
- [ ] H3. Run against the fakepi scenario; verify the flow end-to-end (steps → chat card → resolved row → panel dismiss) with the mockup as the acceptance reference.

---

## Out of scope (unchanged)

- Backend wire contract: titles, message shape, 60s timeout, auto-approve flow, ⌘⏎ targeting — preserved.
- Ungated tools: what + why (D7) — no steps.
- Bash = steps + raw command (D6) — no mechanical segment split.
- The mockup HTML is the design record; it stays as-is (optionally re-synced in a follow-up after implementation).


## Phase I — Tool output threading (follow-up)

Thread the final tool output through the wire so the tool-call view can show it — the gap flagged in E4 is closed.

- [x] **I1.** protocol.go `ToolCall` gains `Output string` (json `output,omitempty`); protocol.ts mirrors it.
- [x] **I2.** Live path (`normalize.go`): `tool_execution_end` parses `result.content[].text`, joins, caps at 32 KiB (honest truncation note), stamps `call.Output` (alongside `Status`).
- [x] **I3.** Transcript restore: pre-v3 (`tool_execution_end` line carries the result → stamped) and v3 (`role:"toolResult"` message carries `toolCallId` + `content[].text` + `isError` → stamped output + error status). `restoredToolCall` construction carries `Output`.
- [x] **I4.** `ToolCallView` renders an Output section (scrollable, select-text) between the steps and Status — shown only when non-empty.
- [x] **I5.** Tests: Go `TestToolEndStoresOutput` + `TestToolEndOutputBlocksAndCap` (live path), `TestRebuildToolCallsRestoresOutput` + `TestRebuildToolCallsRestoresErrorStatus` (transcript restore, v3). 234 frontend tests + full Go suite green.

Honest notes:

- The `agent.tool.output` **stream** remains dead wire (emitted by the backend, no frontend handler) — final output snapshots through `call.Output`; the stream is the live-progress mechanism and is intentionally not double-rendered.
- Restored calls in the pre-v3 transcript format get output only when the end line carries a result (fakepi writes one; older transcripts may not).
- Snapshots carry the full `Output` per call (capped at 32 KiB each) — bounded and honest.
