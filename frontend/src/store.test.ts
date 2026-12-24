import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UIStore } from './store'
import { AUTO_APPROVE_DEFAULTS } from './auto-approve'
import type { BackendEvent, SnapshotMessage } from './protocol'
import { Ev, Stream } from './protocol'

// Node has no rAF; flush synchronously-ish in tests.
beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0))
})

function ev(seq: number, name: string, payload?: unknown): BackendEvent {
  return { type: 'event', seq, name, payload, timestamp: Date.now() }
}

function snap(seq: number): SnapshotMessage {
  return {
    type: 'snapshot',
    seq,
    state: {
      agentName: 'Restored Agent',
      agentSlug: 'restored-agent',
      workspace: { path: '/ws', name: 'ws' },
      agent: {
        status: 'idle',
        messages: [{ id: 'm1', role: 'user', text: 'hi' }],
        toolCalls: [],
      },
      content: null,
      pendingApprovals: [],
      settingsYaml: 'provider: anthropic\n',
    },
  }
}

describe('UIStore', () => {
  it('applies a snapshot as the state baseline', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(10))
    expect(s.state.agentName).toBe('Restored Agent')
    expect(s.state.lastBackendSeq).toBe(10)
    expect(s.state.connected).toBe(true)
    expect(s.state.agent.messages).toHaveLength(1)
    expect(s.state.settingsYaml).toContain('anthropic')
  })

  it('applies sequenced events in order', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AgentStatusChanged, { status: 'reasoning' }))
    expect(s.state.agent.status).toBe('reasoning')
    expect(s.state.lastBackendSeq).toBe(2)
  })

  it('ignores duplicate/replayed events', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(5))
    s.applyBackendMessage(ev(5, Ev.AgentStatusChanged, { status: 'error' }))
    expect(s.state.agent.status).toBe('idle')
  })

  it('requests a resync on a sequence gap instead of applying', () => {
    const s = new UIStore()
    const resync = vi.fn()
    s.resync = resync
    s.applyBackendMessage(snap(3))
    s.applyBackendMessage(ev(9, Ev.AgentStatusChanged, { status: 'error' }))
    expect(resync).toHaveBeenCalledOnce()
    expect(s.state.agent.status).toBe('idle') // not applied
    expect(s.state.lastBackendSeq).toBe(3)
  })

  it('replaces the streaming message when its final version arrives', async () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    // In the real flow, agent.started moves status off 'idle' before any
    // token streams are emitted (the late-stream guard drops streams while
    // the agent is idle/error).
    s.applyBackendMessage(ev(2, Ev.AgentStarted))
    s.applyBackendMessage(ev(3, Ev.AgentStatusChanged, { status: 'reasoning' }))
    s.applyBackendMessage({ type: 'stream', name: Stream.AgentToken, payload: { messageId: 'm9', text: 'hel' } })
    s.applyBackendMessage({ type: 'stream', name: Stream.AgentToken, payload: { messageId: 'm9', text: 'hello' } })
    await new Promise((r) => setTimeout(r, 5)) // let the rAF flush land
    let msgs = s.state.agent.messages
    expect(msgs.filter((m) => m.id === 'm9')).toHaveLength(1)
    expect(msgs.find((m) => m.id === 'm9')?.text).toBe('hello')
    expect(msgs.find((m) => m.id === 'm9')?.streaming).toBe(true)

    s.applyBackendMessage(ev(4, Ev.AgentMessage, { id: 'm9', role: 'assistant', text: 'hello' }))
    msgs = s.state.agent.messages
    expect(msgs.filter((m) => m.id === 'm9')).toHaveLength(1)
    expect(msgs.find((m) => m.id === 'm9')?.streaming).toBeUndefined()
  })

  it('drops late token streams after finalization, before agent.completed (end-of-message flicker)', async () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AgentStarted))
    s.applyBackendMessage(ev(3, Ev.AgentStatusChanged, { status: 'reasoning' }))
    s.applyBackendMessage({ type: 'stream', name: Stream.AgentToken, payload: { messageId: 'm9', text: 'hello' } })
    await new Promise((r) => setTimeout(r, 5))
    expect(s.state.agent.messages.find((m) => m.id === 'm9')?.streaming).toBe(true)

    // The message finalizes, but the run is not yet settled (no
    // agent.completed), so the status guard alone does not cover this.
    s.applyBackendMessage(ev(4, Ev.AgentMessage, { id: 'm9', role: 'assistant', text: 'hello' }))
    s.applyBackendMessage(ev(5, Ev.AgentStatusChanged, { status: 'thinking' }))
    expect(s.state.agent.messages.find((m) => m.id === 'm9')?.streaming).toBeUndefined()

    // A duplicate token stream — buffered before finalization — flushes
    // now. It must not re-mark the message as streaming (that swaps the
    // renderer back to StreamingText and re-fades the whole tail from
    // opacity 0) or re-set the status to 'generating'.
    s.applyBackendMessage({ type: 'stream', name: Stream.AgentToken, payload: { messageId: 'm9', text: 'hello' } })
    await new Promise((r) => setTimeout(r, 5))
    expect(s.state.agent.messages.find((m) => m.id === 'm9')?.streaming).toBeFalsy()
    expect(s.state.agent.status).toBe('thinking')
  })

  it('clears finalized ids on resync so a fresh run is unaffected', async () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AgentStarted))
    s.applyBackendMessage(ev(3, Ev.AgentStatusChanged, { status: 'reasoning' }))
    s.applyBackendMessage({ type: 'stream', name: Stream.AgentToken, payload: { messageId: 'm9', text: 'a' } })
    await new Promise((r) => setTimeout(r, 5))
    s.applyBackendMessage(ev(4, Ev.AgentMessage, { id: 'm9', role: 'assistant', text: 'a' }))
    // Resync (snapshot) resets the finalized set…
    s.applyBackendMessage(snap(5))
    s.applyBackendMessage(ev(6, Ev.AgentStatusChanged, { status: 'reasoning' }))
    // …so a stream for that id is no longer dropped.
    s.applyBackendMessage({ type: 'stream', name: Stream.AgentToken, payload: { messageId: 'm9', text: 'a' } })
    await new Promise((r) => setTimeout(r, 5))
    expect(s.state.agent.messages.some((m) => m.id === 'm9')).toBe(true)
  })

  it('ignores token streams that flush after agent.completed', async () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AgentStarted))
    // Stream the final cumulative text — it's buffered via rAF, which
    // hasn't fired yet.
    s.applyBackendMessage({ type: 'stream', name: Stream.AgentToken, payload: { messageId: 'm9', text: 'final' } })
    // Events fire synchronously: the message is finalized and the agent
    // completes before the rAF flush lands.
    s.applyBackendMessage(ev(3, Ev.AgentMessage, { id: 'm9', role: 'assistant', text: 'final' }))
    s.applyBackendMessage(ev(4, Ev.AgentCompleted))
    expect(s.state.agent.status).toBe('idle')
    const msg = s.state.agent.messages.find((m) => m.id === 'm9')
    expect(msg?.streaming).toBeFalsy()

    // Now let the buffered stream flush.
    await new Promise((r) => setTimeout(r, 5))
    expect(s.state.agent.status).toBe('idle') // not reset to 'generating'
    const after = s.state.agent.messages.find((m) => m.id === 'm9')
    expect(after?.streaming).toBeFalsy() // still finalized, not re-marked
  })

  it('tracks approvals: focus on request, clear on resolve', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AgentToolStarted, { id: 'c1', tool: 'propose_edit', label: 'Edit foo.ts', status: 'running' }))
    const approval = { id: 'ap-1', kind: 'propose_edit', title: 'Edit foo.ts', path: 'foo.ts', what: 'w', why: 'y', diff: '+x' }
    s.applyBackendMessage(ev(3, Ev.ApprovalRequested, approval))
    expect(s.state.pendingApprovals).toHaveLength(1)
    expect(s.state.focusedApprovalId).toBe('ap-1')
    expect(s.state.agent.status).toBe('awaiting_tool_approval')
    expect(s.state.agent.toolCalls[0].status).toBe('pending_approval')
    // what should be persisted on the tool call from the approval
    expect(s.state.agent.toolCalls[0].what).toBe('w')
    // After completion, what should still be present
    s.applyBackendMessage(ev(4, Ev.AgentToolCompleted, { toolCallId: 'c1', status: 'done' }))
    expect(s.state.agent.toolCalls[0].what).toBe('w')
    expect(s.state.agent.toolCalls[0].status).toBe('done')

    s.applyBackendMessage(ev(5, Ev.ApprovalResolved, { approvalId: 'ap-1', decision: 'allow' }))
    expect(s.state.pendingApprovals).toHaveLength(0)
    expect(s.state.focusedApprovalId).toBeNull()
    expect(s.state.agent.status).toBe('reasoning')
  })

  it('keeps parallel same-kind approvals attached to their own tool calls when one resolves', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    // Two parallel propose_edit calls in one turn (pi runs them concurrently).
    s.applyBackendMessage(ev(2, Ev.AgentToolStarted, { id: 'tc-a', tool: 'propose_edit', label: 'Edit a.ts', status: 'running' }))
    s.applyBackendMessage(ev(3, Ev.AgentToolStarted, { id: 'tc-b', tool: 'propose_edit', label: 'Edit b.ts', status: 'running' }))
    // Both approvals arrive before either resolves. toolCallId is the exact
    // backend-supplied link — previously the store guessed "most recent
    // running of kind", which swapped the two, so resolving the first left
    // the second's approvalId dangling on the completed call and BOTH cards
    // disappeared from the chat (the approvals were still actionable via ⌘⏎).
    s.applyBackendMessage(ev(4, Ev.ApprovalRequested, { id: 'ap-a', kind: 'propose_edit', title: 'Edit a.ts', path: 'a.ts', toolCallId: 'tc-a' }))
    s.applyBackendMessage(ev(5, Ev.ApprovalRequested, { id: 'ap-b', kind: 'propose_edit', title: 'Edit b.ts', path: 'b.ts', toolCallId: 'tc-b' }))

    expect(s.state.agent.toolCalls.find((c) => c.id === 'tc-a')).toMatchObject({ status: 'pending_approval', approvalId: 'ap-a' })
    expect(s.state.agent.toolCalls.find((c) => c.id === 'tc-b')).toMatchObject({ status: 'pending_approval', approvalId: 'ap-b' })

    // Approve the first; its tool completes. The second card must remain
    // fully wired: status pending_approval + approvalId present in
    // pendingApprovals (the exact condition Chat renders a card on).
    s.applyBackendMessage(ev(6, Ev.ApprovalResolved, { approvalId: 'ap-a', decision: 'allow' }))
    s.applyBackendMessage(ev(7, Ev.AgentToolCompleted, { toolCallId: 'tc-a', status: 'done' }))

    expect(s.state.pendingApprovals.map((a) => a.id)).toEqual(['ap-b'])
    const b = s.state.agent.toolCalls.find((c) => c.id === 'tc-b')
    expect(b).toMatchObject({ status: 'pending_approval', approvalId: 'ap-b' })
    const approvalById = new Map(s.state.pendingApprovals.map((a) => [a.id, a]))
    expect(b?.approvalId !== undefined && approvalById.has(b.approvalId)).toBe(true)
  })

  it('falls back to kind-based matching when an approval lacks toolCallId', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AgentToolStarted, { id: 'c1', tool: 'run', label: 'Run make', status: 'running' }))
    s.applyBackendMessage(ev(3, Ev.ApprovalRequested, { id: 'ap-1', kind: 'bash', title: 'Run command?', command: 'make' }))
    expect(s.state.agent.toolCalls[0]).toMatchObject({ status: 'pending_approval', approvalId: 'ap-1' })
  })

  it('keeps tool and approval focus mutually exclusive', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))

    s.focusToolCall('tc-1')
    expect(s.state.focusedToolCallId).toBe('tc-1')
    expect(s.state.focusedApprovalId).toBeNull()

    s.focusApproval('ap-1')
    expect(s.state.focusedApprovalId).toBe('ap-1')
    expect(s.state.focusedToolCallId).toBeNull()
  })

  it('clears tool focus on content.updated and AgentReset', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))

    s.focusToolCall('tc-1')
    s.applyBackendMessage(ev(2, Ev.ContentUpdated, { path: 'content.md', content: '# Hi', updatedAt: 1 }))
    expect(s.state.content?.path).toBe('content.md')
    expect(s.state.focusedToolCallId).toBeNull()

    s.focusToolCall('tc-2')
    s.applyBackendMessage(ev(3, Ev.AgentReset))
    expect(s.state.focusedToolCallId).toBeNull()
    expect(s.state.focusedApprovalId).toBeNull()
  })

  it('updates content on content.updated', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.ContentUpdated, { path: 'content.md', content: '# Hi', updatedAt: 1 }))
    expect(s.state.content?.path).toBe('content.md')
  })

  it('clears stale tool focus during snapshot reconciliation', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.focusToolCall('tc-1')
    expect(s.state.focusedToolCallId).toBe('tc-1')
    s.applyBackendMessage(snap(2))
    expect(s.state.focusedToolCallId).toBeNull()
  })
})

describe('notifying mutations (#230)', () => {
  it('surfaces a backend error envelope: listeners fire and notifications grow', () => {
    const s = new UIStore()
    let fired = 0
    const unsub = s.subscribe(() => fired++)
    const before = s.state.notifications.length
    s.applyBackendMessage({ type: 'error', code: 'boom', message: 'something broke' })
    unsub()
    expect(s.state.notifications.length).toBe(before + 1)
    expect(s.state.notifications.at(-1)).toMatchObject({ level: 'error', message: 'boom: something broke' })
    expect(fired).toBeGreaterThan(0)
  })

  it('setAgent notifies listeners', () => {
    const s = new UIStore()
    let fired = 0
    const unsub = s.subscribe(() => fired++)
    s.setAgent({ status: 'idle' })
    unsub()
    expect(fired).toBe(1)
  })

  it('pushNotification notifies listeners, but an empty message mutates nothing', () => {
    const s = new UIStore()
    let fired = 0
    const unsub = s.subscribe(() => fired++)
    s.pushNotification('info', 'hello')
    expect(fired).toBe(1)
    expect(s.state.notifications).toHaveLength(1)
    s.pushNotification('info', '')
    expect(fired).toBe(1) // no-op path: no notify, no mutation
    expect(s.state.notifications).toHaveLength(1)
    unsub()
  })
})

describe('window-sender filtering', () => {
  function snapTagged(seq: number): SnapshotMessage {
    return { ...snap(seq), windowName: 'main' }
  }

  it('drops events sent to another window', () => {
    const s = new UIStore()
    s.applyBackendMessage(snapTagged(1))
    s.applyBackendMessage(ev(2, Ev.AgentStatusChanged, { status: 'error' }), 'win-1')
    expect(s.state.agent.status).toBe('idle') // not applied
    expect(s.state.lastBackendSeq).toBe(1)
  })

  it('applies events sent to its own window', () => {
    const s = new UIStore()
    s.applyBackendMessage(snapTagged(1))
    s.applyBackendMessage(ev(2, Ev.AgentStatusChanged, { status: 'reasoning' }), 'main')
    expect(s.state.agent.status).toBe('reasoning')
    expect(s.state.lastBackendSeq).toBe(2)
  })

  it('applies events with no sender (pre-name or legacy)', () => {
    const s = new UIStore()
    s.applyBackendMessage(snapTagged(1))
    s.applyBackendMessage(ev(2, Ev.AgentStatusChanged, { status: 'reasoning' }))
    expect(s.state.agent.status).toBe('reasoning')
  })

  it('applies sent events before the snapshot identifies the window', () => {
    const s = new UIStore()
    // windowName unknown yet — cannot filter; pass-through is correct
    // (App.tsx buffers these until the snapshot lands anyway).
    s.applyBackendMessage(ev(1, Ev.AgentStatusChanged, { status: 'reasoning' }), 'main')
    expect(s.state.agent.status).toBe('reasoning')
  })
})

describe('approval focus reconciliation', () => {
  it('refocuses a new approval after a resync dropped the old one (dangling focus regression)', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    // ap-1 pending and focused…
    s.applyBackendMessage(ev(2, Ev.ApprovalRequested, { id: 'ap-1', kind: 'propose_edit', title: 'Edit a', path: 'a', what: '', why: '', diff: '' }))
    expect(s.state.focusedApprovalId).toBe('ap-1')
    // …a resync lands a snapshot where the backend no longer has ap-1
    // (agent switch / gap recovery): focus would dangle without reconcile.
    s.applyBackendMessage(snap(3))
    expect(s.state.pendingApprovals).toHaveLength(0)
    expect(s.state.focusedApprovalId).toBeNull()
    // The next approval must auto-focus (previously stayed stuck on ap-1).
    s.applyBackendMessage(ev(4, Ev.ApprovalRequested, { id: 'ap-2', kind: 'bash', title: 'Run', command: 'ls' }))
    expect(s.state.focusedApprovalId).toBe('ap-2')
  })

  it('keeps focus across a snapshot while the approval is still pending', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    const ap = { id: 'ap-1', kind: 'propose_edit', title: 'Edit a', path: 'a', what: '', why: '', diff: '' }
    s.applyBackendMessage(ev(2, Ev.ApprovalRequested, ap))
    const withPending = snap(3)
    withPending.state.pendingApprovals = [ap as never]
    s.applyBackendMessage(withPending)
    expect(s.state.focusedApprovalId).toBe('ap-1')
  })
})

describe('group collapse state', () => {
  it('starts collapsed (empty expanded set)', () => {
    const s = new UIStore()
    expect(s.state.expandedGroups).toBeInstanceOf(Set)
    expect(s.state.expandedGroups.size).toBe(0)
  })

  it('toggleGroup adds then removes a key', () => {
    const s = new UIStore()
    s.toggleGroup('read-c1')
    expect(s.state.expandedGroups.has('read-c1')).toBe(true)
    s.toggleGroup('read-c1')
    expect(s.state.expandedGroups.has('read-c1')).toBe(false)
    expect(s.state.expandedGroups.size).toBe(0)
  })

  it('collapseGroup removes a key (no-op if absent)', () => {
    const s = new UIStore()
    s.expandGroup('read-c1') // start expanded
    expect(s.state.expandedGroups.has('read-c1')).toBe(true)
    s.collapseGroup('read-c1')
    expect(s.state.expandedGroups.has('read-c1')).toBe(false)
    s.collapseGroup('read-c1') // no-op — already absent
    expect(s.state.expandedGroups.size).toBe(0)
  })

  it('expandGroup adds a key (no-op if already present)', () => {
    const s = new UIStore()
    s.expandGroup('read-c1')
    expect(s.state.expandedGroups.has('read-c1')).toBe(true)
    s.expandGroup('read-c1') // no-op
    expect(s.state.expandedGroups.size).toBe(1)
  })

  it('preserves expandedGroups across a snapshot resync', () => {
    const s = new UIStore()
    s.expandGroup('read-c1')
    s.applyBackendMessage(snap(5))
    // Snapshot does not carry expandedGroups — preserved via set() spread.
    expect(s.state.expandedGroups.has('read-c1')).toBe(true)
  })

  it('clears expandedGroups on AgentReset', () => {
    const s = new UIStore()
    s.expandGroup('read-c1')
    s.expandGroup('read-c3')
    expect(s.state.expandedGroups.size).toBeGreaterThan(0)
    s.applyBackendMessage(ev(2, Ev.AgentReset))
    expect(s.state.expandedGroups).toBeInstanceOf(Set)
    expect(s.state.expandedGroups.size).toBe(0)
  })

  it('does not affect expandedGroups on approval resolve', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AgentToolStarted, { id: 'c1', tool: 'propose_edit', label: 'Edit foo.ts', status: 'running' }))
    s.applyBackendMessage(ev(3, Ev.ApprovalRequested, { id: 'ap-1', kind: 'propose_edit', title: 'Edit foo.ts', path: 'foo.ts', what: 'w', why: 'y', diff: '+x' }))
    s.expandGroup('read-c1')
    expect(s.state.expandedGroups.has('read-c1')).toBe(true)
    s.applyBackendMessage(ev(4, Ev.AgentToolCompleted, { toolCallId: 'c1', status: 'done' }))
    s.applyBackendMessage(ev(5, Ev.ApprovalResolved, { approvalId: 'ap-1', decision: 'allow' }))
    expect(s.state.expandedGroups.has('read-c1')).toBe(true) // untouched
  })
})

describe('UIStore auth login flow', () => {
  it('tracks the flow through started → step → prompt → completed', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AuthLoginStarted, { loginId: 'L1', provider: 'github-copilot', authType: 'oauth' }))
    expect(s.state.auth.login).not.toBeNull()
    expect(s.state.auth.login!.provider).toBe('github-copilot')
    expect(s.state.auth.login!.result).toBeNull()

    s.applyBackendMessage(ev(3, Ev.AuthLoginStep, { loginId: 'L1', event: { type: 'device_code', message: 'Enter code', userCode: 'ABCD-1234', url: 'https://github.com/login/device' } }))
    expect(s.state.auth.login!.steps).toHaveLength(1)
    expect(s.state.auth.login!.steps[0].userCode).toBe('ABCD-1234')

    s.applyBackendMessage(ev(4, Ev.AuthLoginPrompt, { loginId: 'L1', promptId: 'P1', prompt: { type: 'manual_code', label: 'Code' } }))
    expect(s.state.auth.login!.prompt).toEqual({ promptId: 'P1', prompt: { type: 'manual_code', label: 'Code' } })

    s.applyBackendMessage(ev(5, Ev.AuthLoginCompleted, { loginId: 'L1', provider: 'github-copilot' }))
    expect(s.state.auth.login!.result).toBe('completed')
    expect(s.state.auth.login!.prompt).toBeNull()
  })

  it('records cancel and failure outcomes with messages', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AuthLoginStarted, { loginId: 'L2', provider: 'openai', authType: 'oauth' }))
    s.applyBackendMessage(ev(3, Ev.AuthLoginCancelled, { loginId: 'L2', message: 'user cancelled' }))
    expect(s.state.auth.login!.result).toBe('cancelled')
    expect(s.state.auth.login!.message).toBe('user cancelled')

    s.beginAuthLogin({ loginId: 'L3', provider: 'xai', authType: 'oauth' })
    s.applyBackendMessage(ev(4, Ev.AuthLoginFailed, { loginId: 'L3', message: 'boom' }))
    expect(s.state.auth.login!.result).toBe('failed')
    expect(s.state.auth.login!.message).toBe('boom')
  })

  it('ignores flow events for a different loginId', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.beginAuthLogin({ loginId: 'L1', provider: 'a', authType: 'oauth' })
    s.applyBackendMessage(ev(2, Ev.AuthLoginStep, { loginId: 'OTHER', event: { type: 'info', message: 'nope' } }))
    expect(s.state.auth.login!.steps).toHaveLength(0)
    s.applyBackendMessage(ev(3, Ev.AuthLoginCompleted, { loginId: 'OTHER' }))
    expect(s.state.auth.login!.result).toBeNull() // still in flight
  })

  it('keeps an in-flight login across a status refresh but drops a finished one', () => {
    const s = new UIStore()
    const status = { providers: [{ id: 'a', name: 'A', oauth: true, apiKey: false, configured: false }], credentials: [] }
    s.setAuthStatus(status)
    s.beginAuthLogin({ loginId: 'L1', provider: 'a', authType: 'oauth' })
    s.setAuthStatus(status) // in-flight → preserved
    expect(s.state.auth.login).not.toBeNull()

    s.applyBackendMessage(snap(1)) // reset
    s.beginAuthLogin({ loginId: 'L2', provider: 'a', authType: 'oauth' })
    s.applyBackendMessage(ev(2, Ev.AuthLoginCompleted, { loginId: 'L2' }))
    s.setAuthStatus(status) // finished → dropped
    expect(s.state.auth.login).toBeNull()
  })

  it('stores models per provider without dropping other providers', () => {
    const s = new UIStore()
    s.setAuthModels([{ id: 'm1', name: 'M1', provider: 'a' }], 'a')
    expect(s.state.auth.modelsByProvider['a']).toEqual([{ id: 'm1', name: 'M1', provider: 'a' }])
    s.setAuthModels([{ id: 'm2', name: 'M2', provider: 'b' }], 'b')
    expect(s.state.auth.modelsByProvider['b']).toHaveLength(1)
    // Each provider keeps its own entry — no single-slot clobbering.
    expect(s.state.auth.modelsByProvider['a']).toHaveLength(1)
    s.setAuthModels([], 'a')
    expect(s.state.auth.modelsByProvider['a']).toHaveLength(0)
    expect(s.state.auth.modelsByProvider['b']).toHaveLength(1)
  })

  it('clearAuthModels empties every provider cache but keeps the in-flight login flow', () => {
    const s = new UIStore()
    s.setAuthModels([{ id: 'm1', name: 'M1', provider: 'a' }], 'a')
    s.setAuthModels([{ id: 'm2', name: 'M2', provider: 'b' }], 'b')
    s.beginAuthLogin({ loginId: 'L1', provider: 'a', authType: 'oauth' })
    s.clearAuthModels()
    expect(s.state.auth.modelsByProvider).toEqual({})
    expect(s.state.auth.login?.loginId).toBe('L1')
  })
})

describe('settings draft (Advanced pane)', () => {
  it('sets, ignores a no-op set and clears the draft', () => {
    const s = new UIStore()
    expect(s.state.settingsDraft).toBeNull()
    s.setSettingsDraft('provider: x\n')
    expect(s.state.settingsDraft).toBe('provider: x\n')
    s.setSettingsDraft('provider: x\n') // same content — a no-op
    expect(s.state.settingsDraft).toBe('provider: x\n')
    s.setSettingsDraft(null)
    expect(s.state.settingsDraft).toBeNull()
  })
})

describe('content pin + library', () => {
  const doc = { path: 'a.md', content: '# A', updatedAt: 1 }

  it('pins content on pinContent and keeps it across focus moves', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.pinContent()
    expect(s.state.contentPinned).toBe(true)
    expect(s.state.focusedApprovalId).toBeNull()

    s.focusApproval('ap-1')
    expect(s.state.contentPinned).toBe(true)

    s.pinContent()
    s.focusToolCall('tc-1')
    expect(s.state.contentPinned).toBe(true)
  })

  it('a new approval does not clear the pin (approvals are chat-only)', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.pinContent()
    s.applyBackendMessage(ev(2, Ev.ApprovalRequested, { id: 'ap-1', kind: 'bash', title: 't', command: 'make x' }))
    expect(s.state.contentPinned).toBe(true)
    expect(s.state.focusedApprovalId).toBe('ap-1')
  })

  it('content.updated pins whenever there is a document; null clears', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))

    // Fresh agent output pins (shows itself).
    s.applyBackendMessage(ev(2, Ev.ContentUpdated, doc))
    expect(s.state.contentPinned).toBe(true)
    expect(s.state.content?.path).toBe('a.md')

    // An approval in flight does NOT unpin — the pin survives (chat-only approvals).
    s.applyBackendMessage(ev(3, Ev.ApprovalRequested, { id: 'ap-1', kind: 'bash', title: 't', command: 'ls' }))
    expect(s.state.contentPinned).toBe(true)

    // User browses the library mid-approval → pins. New content still pins,
    // but the doc still updates.
    s.pinContent()
    s.applyBackendMessage(ev(4, Ev.ContentUpdated, { ...doc, path: 'b.md' }))
    expect(s.state.contentPinned).toBe(true)
    expect(s.state.content?.path).toBe('b.md')

    // Reset (null payload) clears both.
    s.applyBackendMessage(ev(5, Ev.ContentUpdated, null))
    expect(s.state.content).toBeNull()
    expect(s.state.contentPinned).toBe(false)
  })

  it('tracks the content library from snapshots and events', () => {
    const s = new UIStore()
    const snapMsg = snap(1)
    snapMsg.state.contentLibrary = [{ name: 'x.md', format: 'markdown', sizeBytes: 3, updatedAt: 1 }]
    s.applyBackendMessage(snapMsg)
    expect(s.state.contentLibrary).toHaveLength(1)

    s.applyBackendMessage(ev(2, Ev.ContentLibraryChanged, { entries: [] }))
    expect(s.state.contentLibrary).toHaveLength(0)
  })

  it('agent reset clears the pin, the diff pin and content but keeps the library', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.ContentLibraryChanged, { entries: [{ name: 'x.md', format: 'markdown', sizeBytes: 1, updatedAt: 1 }] }))
    s.pinContent()
    s.pinDiff({ title: 'Edit cli.ts', path: 'src/cli.ts', diff: '@@' })
    s.applyBackendMessage(ev(3, Ev.AgentReset))
    expect(s.state.contentPinned).toBe(false)
    expect(s.state.content).toBeNull()
    expect(s.state.contentLibrary).toHaveLength(1)
    expect(s.state.diffPin).toBeNull()
  })
})

describe('diff pin', () => {
  const pin = { title: 'Edit cli.ts', path: 'src/cli.ts', diff: '@@ mock @@' }

  it('pinDiff sets the pin, clears a tool focus and keeps a content pin', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.focusToolCall('tc-1')
    s.pinContent()
    s.pinDiff(pin)
    expect(s.state.diffPin).toEqual(pin)
    expect(s.state.focusedToolCallId).toBeNull()
    expect(s.state.contentPinned).toBe(true)
  })

  it('pinDiff keeps an active approval focus (the ⌘⏎ target is untouched)', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AgentToolStarted, { id: 'c1', tool: 'propose_edit', label: 'Edit cli.ts', status: 'running' }))
    s.applyBackendMessage(ev(3, Ev.ApprovalRequested, { id: 'ap-1', kind: 'propose_edit', title: 'Edit cli.ts', path: 'cli.ts', what: 'w', why: 'y' }))
    expect(s.state.focusedApprovalId).toBe('ap-1')
    s.pinDiff(pin)
    expect(s.state.focusedApprovalId).toBe('ap-1')
    expect(s.state.diffPin).toEqual(pin)
  })

  it('pinDiff on an empty document still pins the diff (modal shows the diff)', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.pinDiff(pin)
    expect(s.state.diffPin).toEqual(pin)
  })
})

describe('UIStore auto-approve', () => {
  const approval = (id: string) => ({
    id,
    kind: 'propose_edit' as const,
    title: 'coconut://propose_edit',
    path: 'a.ts',
    what: 'Fix typo',
    why: 'spelling',
  })

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** A store with one approval already pending, with the mode off or on. */
  function withApproval(on: boolean) {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    if (on) s.setAutoApprove(true)
    s.applyBackendMessage(ev(2, Ev.ApprovalRequested, approval('ap-1')))
    return s
  }

  it('is off by default: an arriving approval arms no clock', () => {
    const s = withApproval(false)
    expect(s.state.autoApprove.on).toBe(false)
    expect(s.state.autoApprove.deadlines).toEqual({})
  })

  it('arms a clock on request and drops it on resolve', () => {
    const s = withApproval(true)
    expect(s.state.autoApprove.deadlines['ap-1'].mode).toBe('running')
    s.applyBackendMessage(ev(3, Ev.ApprovalResolved, { approvalId: 'ap-1' }))
    expect(s.state.autoApprove.deadlines['ap-1']).toBeUndefined()
  })

  it('cancels one card\'s clock without touching the others', () => {
    const s = withApproval(true)
    s.applyBackendMessage(ev(3, Ev.ApprovalRequested, approval('ap-2')))
    s.cancelApprovalClock('ap-1')
    expect(s.state.autoApprove.deadlines['ap-1'].mode).toBe('cancelled')
    expect(s.state.autoApprove.deadlines['ap-2'].mode).toBe('running')
  })

  it('clears every clock on switch-off, and switch-on never re-arms what was already waiting', () => {
    const s = withApproval(true)
    expect(s.state.autoApprove.deadlines['ap-1'].mode).toBe('running')

    s.setAutoApprove(false)
    expect(s.state.autoApprove.deadlines).toEqual({})

    // Forward-only: this approval was waiting before the second switch-on, so
    // it comes back untimed rather than on a fresh fuse.
    s.setAutoApprove(true)
    expect(s.state.autoApprove.deadlines['ap-1'].mode).toBe('manual')
  })

  it('arms only a request that arrives after the switch was turned on', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    // Pending while off: no clock at all.
    s.applyBackendMessage(ev(2, Ev.ApprovalRequested, approval('ap-old')))
    expect(s.state.autoApprove.deadlines['ap-old']).toBeUndefined()

    s.setAutoApprove(true)
    s.applyBackendMessage(ev(3, Ev.ApprovalRequested, approval('ap-new')))
    expect(s.state.autoApprove.deadlines['ap-old'].mode).toBe('manual')
    expect(s.state.autoApprove.deadlines['ap-new'].mode).toBe('running')
  })

  it('sends allow through the injected transport when a clock expires', () => {
    const sent: string[] = []
    const s = new UIStore()
    s.respondApproval = async (approvalId, decision) => {
      sent.push(`${decision}:${approvalId}`)
      return true
    }
    s.applyBackendMessage(snap(1))
    s.setAutoApprove(true)
    s.applyBackendMessage(ev(2, Ev.ApprovalRequested, approval('ap-1')))

    vi.advanceTimersByTime(AUTO_APPROVE_DEFAULTS.floorMs - 1)
    expect(sent).toEqual([])
    vi.advanceTimersByTime(1)
    expect(sent).toEqual(['allow:ap-1'])
  })

  it('re-derives clocks from a snapshot, keeping a cancelled decision', () => {
    const s = withApproval(true)
    s.cancelApprovalClock('ap-1')
    const restored = snap(2)
    restored.state.pendingApprovals = [approval('ap-1')]
    s.applyBackendMessage(restored)
    expect(s.state.autoApprove.deadlines['ap-1'].mode).toBe('cancelled')
  })
})

describe('thinking level', () => {
  it('agent.thinking.changed updates the live level', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AgentThinkingChanged, { level: 'high' }))
    expect(s.state.thinkingLevel).toBe('high')
  })

  it('a snapshot re-seeds the live level', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AgentThinkingChanged, { level: 'max' }))
    const next = snap(3)
    next.state.thinkingLevel = 'low'
    s.applyBackendMessage(next)
    expect(s.state.thinkingLevel).toBe('low')
  })

  it('ignores a thinking event with an empty level', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.AgentThinkingChanged, { level: '' }))
    expect(s.state.thinkingLevel).toBe('')
  })
})

describe('compaction rail state', () => {
  it('starts with no compaction rail', () => {
    const s = new UIStore()
    expect(s.state.compaction).toBeNull()
    expect(s.state.contentModalOpen).toBe(false)
  })

  it('sets the phase on compaction.changed', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.CompactionChanged, { phase: 'compacting' }))
    expect(s.state.compaction).toEqual({ phase: 'compacting' })
  })

  it('carries the summary when the backend provides one', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.CompactionChanged, { phase: 'compacted', summary: 'Summarized 40 turns.' }))
    expect(s.state.compaction).toEqual({ phase: 'compacted', summary: 'Summarized 40 turns.' })
  })

  it('clears the rail on AgentReset', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.CompactionChanged, { phase: 'compacting' }))
    s.applyBackendMessage(ev(3, Ev.AgentReset))
    expect(s.state.compaction).toBeNull()
  })

  it('keeps the rail across a snapshot (UI-only state is not cleared)', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyBackendMessage(ev(2, Ev.CompactionChanged, { phase: 'compacting' }))
    s.applyBackendMessage(snap(3))
    expect(s.state.compaction).toEqual({ phase: 'compacting' })
  })
})
