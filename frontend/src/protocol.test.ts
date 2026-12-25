/**
 * Pins the WIRE SHAPE of the envelopes mirrored from
 * internal/protocol/protocol.go (the Go file is the source of truth;
 * this file is a MANUAL mirror — see the header note in protocol.ts).
 *
 * TypeScript interfaces vanish at runtime, so these tests do two jobs:
 *
 *  1. TYPE-LEVEL pins: the typed literals below fail `tsc --noEmit` if a
 *     mirrored field is renamed, dropped, or retyped (the compile-time
 *     guard against drift in either direction).
 *  2. RUNTIME pins: the exact JSON keys that Go's `json.Marshal` produces
 *     for each envelope (including `omitempty` behavior — fields Go
 *     omits when empty must not be required by the frontend, and camelCase
 *     names like `commandId`/`correlationId` must survive the wire).
 *
 * If this test fails, DO NOT "fix" protocol.ts to match: re-read
 * internal/protocol/protocol.go, mirror the change there, and update the
 * fixture here. See issue #119.
 */
import { describe, expect, it } from 'vitest'
import {
  Cmd,
  Ev,
  Status,
  Stream,
  getStatusLabel,
  isToolStatus,
  makeCommand,
  type AgentStatus,
  type BackendEvent,
  type ChatMessage,
  type Command,
  type CommandResponse,
  type ErrorMessage,
  type SnapshotMessage,
  type StreamMessage,
  type ToolCall,
} from './protocol'

// Type-level pins (issue #137, Drift 1 — Option A: mirror). These literals
// fail `tsc --noEmit` if the legacy 'awaiting_approval' member is dropped or
// retyped from the AgentStatus union.
const legacyApprovalStatus: AgentStatus = 'awaiting_approval'

// Type-level pins (issue #137, Drift 2 — Option B: keep seq optional).
// These literals fail `tsc --noEmit` if seq ever becomes required on
// ChatMessage/ToolCall — the documented divergence must not flip silently.
const seqlessMessage: ChatMessage = { id: 'm1', role: 'assistant', text: 'hi' }
const seqlessToolCall: ToolCall = { id: 't1', tool: 'run', label: 'Run shell', status: 'done' }

// Hand-written to match what Go's encoding/json produces for the types in
// internal/protocol/protocol.go (field names come from the `json:` tags,
// omitempty fields are absent when empty).

describe('Command wire shape (Go: Command)', () => {
  it('uses the exact JSON keys type/id/name (+ optional payload)', () => {
    const wire = '{"type":"command","id":"cmd_1","name":"agent.rename","payload":{"name":"x"}}'
    const cmd = JSON.parse(wire) as Command
    expect(Object.keys(cmd).sort()).toEqual(['id', 'name', 'payload', 'type'])
    expect(cmd.type).toBe('command')
    expect(cmd.id).toBe('cmd_1')
    expect(cmd.name).toBe('agent.rename')
  })

  it('accepts a command with no payload (omitempty on the Go side)', () => {
    const cmd = JSON.parse('{"type":"command","id":"cmd_2","name":"agent.list"}') as Command
    expect(cmd.payload).toBeUndefined()
    expect(cmd.name).toBe('agent.list')
  })

  it('makeCommand emits the Go-expected envelope (payload omitted when unset)', () => {
    const cmd = makeCommand(Cmd.SessionRestore)
    expect(cmd.type).toBe('command')
    expect(cmd.id.startsWith('cmd_')).toBe(true)
    expect(cmd.name).toBe('session.restore')
    // Go's Command.Payload is omitempty: an unset payload must not appear
    // on the wire we send back.
    expect(JSON.parse(JSON.stringify(cmd))).not.toHaveProperty('payload')
  })
})

describe('CommandResponse wire shape (Go: CommandResponse)', () => {
  it('pins the ok-response keys: type/commandId/ok/payload', () => {
    const ok = {
      type: 'command_response' as const,
      commandId: 'cmd_1',
      ok: true,
      payload: { version: '1.2.3' },
    }
    const wire = JSON.parse(JSON.stringify(ok)) as CommandResponse
    expect(Object.keys(wire).sort()).toEqual(['commandId', 'ok', 'payload', 'type'])
    expect(wire.error).toBeUndefined()
    expect(wire.commandId).toBe('cmd_1')
  })

  it('Go omits a nil payload: the frontend must tolerate its absence', () => {
    // json:"payload,omitempty" in protocol.go — a successful response with
    // no payload has exactly three keys on the wire.
    const wire = '{"type":"command_response","commandId":"cmd_2","ok":true}'
    const resp = JSON.parse(wire) as CommandResponse
    expect(Object.keys(resp).sort()).toEqual(['commandId', 'ok', 'type'])
    expect(resp.payload).toBeUndefined()
    expect(resp.ok).toBe(true)
  })

  it('pins the error-response shape: camelCase error{code,message}, no payload', () => {
    const err = {
      type: 'command_response' as const,
      commandId: 'cmd_3',
      ok: false,
      error: { code: 'agent_not_found', message: 'no such agent' },
    }
    const wire = JSON.parse(JSON.stringify(err)) as CommandResponse
    expect(Object.keys(wire).sort()).toEqual(['commandId', 'error', 'ok', 'type'])
    expect(wire.ok).toBe(false)
    expect(wire.error).toEqual({ code: 'agent_not_found', message: 'no such agent' })
    // The Go ErrorInfo field names are pinned: code + message (not msg/detail).
    expect(wire.error && 'code' in wire.error).toBe(true)
    expect(wire.error && 'message' in wire.error).toBe(true)
  })
})

describe('BackendEvent wire shape (Go: Event)', () => {
  it('pins type/seq/name/payload/timestamp with optional correlationId', () => {
    // Go: Timestamp has NO omitempty (always on the wire); CorrelationID
    // does (absent when empty).
    const wire = JSON.parse(
      '{"type":"event","seq":42,"name":"agent.started","payload":{"messageId":"m1","text":"hi"},"timestamp":1700000000000}',
    ) as BackendEvent
    expect(Object.keys(wire).sort()).toEqual(['name', 'payload', 'seq', 'timestamp', 'type'])
    expect(wire.correlationId).toBeUndefined()
    expect(wire.seq).toBe(42)
    expect(wire.timestamp).toBe(1700000000000)
    expect(wire.name).toBe('agent.started')
  })

  it('accepts a correlationId under the camelCase key', () => {
    const wire = JSON.parse(
      '{"type":"event","seq":1,"name":"workspace.changed","timestamp":1,"correlationId":"corr-1"}',
    ) as BackendEvent
    expect(wire.correlationId).toBe('corr-1')
  })
})

describe('StreamMessage wire shape (Go: Stream)', () => {
  it('is unsequenced: type/name/payload only, no seq', () => {
    const wire = JSON.parse('{"type":"stream","name":"agent.token","payload":{"messageId":"m1","text":"abc"}}') as StreamMessage
    expect(Object.keys(wire).sort()).toEqual(['name', 'payload', 'type'])
    expect(wire.name).toBe(Stream.AgentToken)
  })
})

describe('ErrorMessage wire shape (Go: ErrorMessage)', () => {
  it('pins type/code/message', () => {
    const wire = JSON.parse('{"type":"error","code":"sidecar_lost","message":"gone"}') as ErrorMessage
    expect(Object.keys(wire).sort()).toEqual(['code', 'message', 'type'])
    expect(wire.code).toBe('sidecar_lost')
    expect(wire.message).toBe('gone')
  })
})

describe('SnapshotMessage wire shape (Go: Snapshot + SnapshotState)', () => {
  const snapshot = JSON.parse(`{
    "type": "snapshot",
    "seq": 7,
    "state": {
      "agentName": "Agent",
      "agentSlug": "agent",
      "workspace": { "path": "/ws", "name": "ws" },
      "agent": { "status": "idle", "messages": [], "toolCalls": [] },
      "content": null,
      "pendingApprovals": [],
      "settings": { "provider": "anthropic", "model": "x", "bashWhitelist": [] }
    }
  }`) as SnapshotMessage

  it('pins the top-level keys: type/seq/state', () => {
    expect(Object.keys(snapshot).sort()).toEqual(['seq', 'state', 'type'])
    expect(snapshot.type).toBe('snapshot')
    expect(snapshot.seq).toBe(7)
  })

  it('pins the SnapshotState keys the frontend reducer reads', () => {
    // Mirrors Go SnapshotState: required fields always present,
    // contentLibrary/thinkingLevel omitempty (absent above), content is a
    // plain pointer field (null on the wire, never absent).
    expect(Object.keys(snapshot.state).sort()).toEqual([
      'agent',
      'agentName',
      'agentSlug',
      'content',
      'pendingApprovals',
      'settings',
      'workspace',
    ])
    expect(snapshot.state.content).toBeNull()
    expect(snapshot.state.agentName).toBe('Agent')
    expect(snapshot.state.agent.status).toBe('idle')
  })

  it('carries omitempty state fields under camelCase when set', () => {
    const withExtras = JSON.parse(`{
      "type": "snapshot",
      "seq": 8,
      "state": {
        "agentName": "A",
        "agentSlug": "a",
        "workspace": { "path": "/p", "name": "p", "homeDir": "/home/u" },
        "agent": { "status": "idle", "messages": [], "toolCalls": [] },
        "content": null,
        "pendingApprovals": [
          { "id": "a1", "kind": "bash", "title": "ls", "toolCallId": "t1", "command": "ls" }
        ],
        "settings": { "provider": "anthropic", "model": "", "bashWhitelist": [] },
        "contentLibrary": [{ "name": "report.md", "format": "markdown", "sizeBytes": 10, "updatedAt": 20 }],
        "thinkingLevel": "medium"
      }
    }`) as SnapshotMessage
    expect(withExtras.state.contentLibrary?.[0].name).toBe('report.md')
    expect(withExtras.state.thinkingLevel).toBe('medium')
    expect(withExtras.state.pendingApprovals[0].toolCallId).toBe('t1')
    expect(withExtras.state.workspace.homeDir).toBe('/home/u')
  })
})

describe('name registries stay in sync with the Go constants', () => {
  // These literals pin EVERY name in Go's Cmd/Ev/Stream const blocks
  // (internal/protocol/protocol.go) — a rename/drop/extra key in either
  // direction must fail this test, not just a subset of the dispatch surface.
  // Keep in sync manually: the Go file is the source of truth.

  it('pins every Cmd name (37) to the Go constants', () => {
    expect(Cmd).toEqual({
      SessionRestore: 'session.restore',
      AgentOpen: 'agent.open',
      AgentRename: 'agent.rename',
      AgentReset: 'agent.reset',
      AgentList: 'agent.list',
      AgentPromptGet: 'agent.prompt.get',
      AgentPromptSet: 'agent.prompt.set',
      AgentThinkingSet: 'agent.thinking.set',
      AgentThinkingGet: 'agent.thinking.get',
      WorkspacePick: 'workspace.pick',
      WorkspaceSet: 'workspace.set',
      AgentStart: 'agent.start',
      AgentCancel: 'agent.cancel',
      ApprovalRespond: 'agent.approval.respond',
      ContentSelect: 'content.select',
      SettingsGet: 'settings.get',
      SettingsSave: 'settings.save',
      SettingsValidate: 'settings.validate',
      ConfigurationGet: 'configuration.get',
      ConfigurationSelect: 'configuration.select',
      ConfigurationWhitelistSave: 'configuration.whitelist.save',
      WindowNew: 'window.new',
      AppVersion: 'app.version',
      // diagnostics.log was removed with the TEMP flicker-diagnosis plumbing
      // (#115/#124); custom_provider.* (#105) adds two more — the pin must
      // track Go's Cmd block exactly.
      AuthStatus: 'auth.status',
      AuthLogin: 'auth.login',
      AuthLoginPrompt: 'auth.login.prompt',
      AuthLoginCancel: 'auth.login.cancel',
      AuthLogout: 'auth.logout',
      AuthSetApiKey: 'auth.set_api_key',
      AuthModels: 'auth.models',
      CustomProviderList: 'custom_provider.list',
      CustomProviderDiscover: 'custom_provider.discover_models',
      CustomProviderSave: 'custom_provider.save',
      CustomProviderRemove: 'custom_provider.remove',
      UpdateCheck: 'update.check',
      UpdateInstall: 'update.install',
      UpdateOpenRelease: 'update.open_release',
    })
  })

  it('pins every Ev name (30) to the Go constants', () => {
    expect(Ev).toEqual({
      SessionRestored: 'session.restored',
      WorkspaceChanged: 'workspace.changed',
      AgentReset: 'agent.session.reset',
      AgentStarted: 'agent.started',
      AgentStatusChanged: 'agent.status.changed',
      AgentMessage: 'agent.message.appended',
      AgentToolStarted: 'agent.tool.started',
      AgentToolCompleted: 'agent.tool.completed',
      ApprovalRequested: 'agent.approval.requested',
      ApprovalResolved: 'agent.approval.resolved',
      AgentCompleted: 'agent.completed',
      AgentFailed: 'agent.failed',
      SidecarLost: 'agent.sidecar.lost',
      ContentUpdated: 'content.updated',
      ContentLibraryChanged: 'content.library.changed',
      WindowStateChanged: 'window.state.changed',
      SettingsChanged: 'settings.changed',
      Notification: 'notification.created',
      CompactionChanged: 'compaction.changed',
      AgentThinkingCompleted: 'agent.thinking.completed',
      AgentPromptChanged: 'agent.prompt.changed',
      AgentThinkingChanged: 'agent.thinking.changed',
      AgentModelChanged: 'agent.model.changed',
      AuthLoginStarted: 'auth.login.started',
      AuthLoginStep: 'auth.login.step',
      AuthLoginPrompt: 'auth.login.prompt',
      AuthLoginCompleted: 'auth.login.completed',
      AuthLoginCancelled: 'auth.login.cancelled',
      AuthLoginFailed: 'auth.login.failed',
      UpdateAvailable: 'update.available',
    })
  })

  it('pins every Stream name (3) to the Go constants', () => {
    expect(Stream).toEqual({
      AgentToken: 'agent.token',
      ToolOutput: 'agent.tool.output',
      AgentThinking: 'agent.thinking',
    })
  })
})

// ---------------------------------------------------------------------------
// Issue #137 — TS view-model drift vs Go protocol (pins for the chosen
// design: Drift 1 = Option A mirror, Drift 2 = Option B keep-optional).
// ---------------------------------------------------------------------------

describe('Drift 1 — legacy awaiting_approval status (Option A: mirror)', () => {
  // Type-level pin: `legacyApprovalStatus` above fails tsc --noEmit if the
  // union member is dropped; this runtime pin asserts the value survives.
  it('admits the legacy union member', () => {
    expect(legacyApprovalStatus).toBe('awaiting_approval')
    expect(Status.AwaitingApprovalLegacy).toBe('awaiting_approval')
  })

  it('isToolStatus treats awaiting_approval as a tool status', () => {
    expect(isToolStatus('awaiting_approval')).toBe(true)
    expect(isToolStatus('awaiting_tool_approval')).toBe(true)
    expect(isToolStatus('running_tool')).toBe(true)
  })

  it('getStatusLabel returns the same label for the legacy and modern values', () => {
    expect(getStatusLabel('awaiting_approval')).toBe(getStatusLabel('awaiting_tool_approval'))
    expect(getStatusLabel('awaiting_approval')).toBe('waiting for your approval...')
  })

  it('an agent.status.changed payload carrying the legacy value parses and is admitted identically', () => {
    // What the backend actually emits: setStatus(protocol.StatusAwaitingApproval, "")
    // in internal/core/normalize.go:536 — payload {"status": "awaiting_approval"}.
    const wire =
      '{"type":"event","seq":3,"name":"agent.status.changed","payload":{"status":"awaiting_approval"},"timestamp":1700000000000}'
    const event = JSON.parse(wire) as BackendEvent
    expect(event.name).toBe(Ev.AgentStatusChanged)
    const payload = event.payload as { status?: AgentStatus }
    // The payload admits the value into the union (no @ts error above /
    // here) and every consumer helper treats it identically to the modern
    // awaiting_tool_approval value.
    const status = payload?.status
    expect(status).toBe('awaiting_approval')
    expect(isToolStatus(status as AgentStatus)).toBe(true)
    expect(getStatusLabel(status as AgentStatus)).toBe(getStatusLabel('awaiting_tool_approval'))
  })
})

describe('Drift 2 — seq optionality on ChatMessage/ToolCall (Option B: keep optional + document)', () => {
  // Type-level pins: `seqlessMessage` / `seqlessToolCall` above fail
  // tsc --noEmit if seq becomes required. This runtime pin documents the
  // wire asymmetry: Go always emits seq (no omitempty), yet the view model
  // must tolerate seq-less in-flight atoms.
  it('seq-ed wire atoms and seq-less in-flight atoms coexist; seq-less sort last with relative order', () => {
    // The type-level pin literals compile as seq-less atoms (tsc --noEmit
    // fails if seq ever becomes required on either interface).
    expect(seqlessMessage.seq).toBeUndefined()
    expect(seqlessToolCall.seq).toBeUndefined()

    // Mixed input: two seq-less in-flight atoms (as store-streams.ts pushes)
    // around one Go-wire tool call (seq present, no omitempty on the Go side).
    const wire = JSON.stringify([
      { id: 'm1', role: 'assistant', text: '', thinking: 'live thought' },
      { id: 'c1', seq: 1, tool: 'run', label: 'Run shell', status: 'done' },
      { id: 'm2', role: 'assistant', text: 'live text', streaming: true },
    ])
    const parsed = JSON.parse(wire) as Array<ChatMessage | ToolCall>

    // Round-trip: seq-ed atoms keep their seq; seq-less atoms keep seq
    // undefined (the divergence is tolerated, not fabricated).
    const roundTripped = JSON.parse(JSON.stringify(parsed)) as Array<ChatMessage | ToolCall>
    expect(roundTripped[0].seq).toBeUndefined()
    expect(roundTripped[1].seq).toBe(1)
    expect(roundTripped[2].seq).toBeUndefined()

    // Ordering contract (mirrors timeline.ts compareAtoms — re-implemented
    // here deliberately, per #137: this pin must NOT depend on the timeline
    // module). Same expectation as timeline.test.ts's seq-less sort pin.
    type Atom = { id: string; seq?: number; kind: 'message' | 'tool'; index: number }
    const isTool = (item: ChatMessage | ToolCall): item is ToolCall => 'tool' in item
    const atoms: Atom[] = parsed.map((item, index) => ({
      id: item.id,
      seq: item.seq,
      kind: isTool(item) ? 'tool' : 'message',
      index,
    }))
    const ordered = [...atoms].sort((a, b) => {
      const aHasSeq = a.seq !== undefined
      const bHasSeq = b.seq !== undefined
      if (aHasSeq && bHasSeq) return (a.seq as number) - (b.seq as number)
      if (aHasSeq !== bHasSeq) return aHasSeq ? -1 : 1
      if (a.kind !== b.kind) return a.kind === 'message' ? -1 : 1
      return a.index - b.index
    })
    expect(ordered.map((atom) => atom.id)).toEqual(['c1', 'm1', 'm2'])
    // Seq-less atoms keep their relative input order (m1 before m2).
    expect(ordered[1].id).toBe('m1')
    expect(ordered[2].id).toBe('m2')
  })
})
