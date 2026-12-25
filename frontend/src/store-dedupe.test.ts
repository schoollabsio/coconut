/**
 * Regression suite for #108: user chat messages duplicated in the timeline.
 *
 * A single composer message showed up 3–6 times (identical content,
 * back-to-back) on an out-of-date build. The current code defends the
 * timeline with three independent layers; each is pinned here so a future
 * refactor cannot quietly reopen the duplication path:
 *
 *  1. applyEvent drops any event whose seq is not ahead of the last applied
 *     seq (transport replay / redelivery).
 *  2. the agent.message.appended handler replaces by message id instead of
 *     blindly appending (re-appended events for a known id).
 *  3. a snapshot replaces the message list wholesale, so a resync rebuild
 *     (history rows use different ids, e.g. "h*" vs live "m*") can never
 *     collide with rows already in state.
 */
import { describe, expect, it, vi } from 'vitest'
import { UIStore } from './store'
import type { BackendEvent, SnapshotMessage } from './protocol'
import { Ev } from './protocol'
import { buildTimeline } from './timeline'

// Node has no rAF; flush synchronously-ish in tests.
vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0))

function ev(seq: number, name: string, payload?: unknown): BackendEvent {
  return { type: 'event', seq, name, payload, timestamp: Date.now() }
}

function userMsg(id: string, text: string, seq?: number) {
  return { id, role: 'user' as const, text, seq }
}

function snap(seq: number, messages: SnapshotMessage['state']['agent']['messages']): SnapshotMessage {
  return {
    type: 'snapshot',
    seq,
    state: {
      agentName: 'Agent',
      agentSlug: 'agent',
      workspace: { path: '/ws', name: 'ws' },
      agent: { status: 'idle', messages, toolCalls: [] },
      content: null,
      pendingApprovals: [],
      settings: { provider: 'anthropic', model: '', bashWhitelist: [] },
    },
  }
}

function userRows(s: UIStore) {
  return s.state.agent.messages.filter((m) => m.role === 'user')
}

describe('#108 user-message dedupe', () => {
  it('appends a fresh user message exactly once', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1, []))
    s.applyBackendMessage(ev(2, Ev.AgentMessage, userMsg('m2', 'switch to the opus model', 2)))
    expect(s.state.agent.messages).toHaveLength(1)
    expect(userRows(s)).toHaveLength(1)
  })

  it('drops a replayed append (same seq, redelivered by the transport)', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1, []))
    const append = ev(2, Ev.AgentMessage, userMsg('m2', 'hello', 2))
    s.applyBackendMessage(append)
    s.applyBackendMessage(append) // v3-style redelivery of the same envelope
    s.applyBackendMessage(ev(2, Ev.AgentMessage, userMsg('m2', 'hello', 2)))
    expect(userRows(s)).toHaveLength(1)
    expect(s.state.lastBackendSeq).toBe(2)
  })

  it('replaces rather than duplicates when an append is re-sent under a new seq', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1, []))
    s.applyBackendMessage(ev(2, Ev.AgentMessage, userMsg('m2', 'hello', 2)))
    // Same message id re-appended (e.g. a correction or a re-broadcast):
    // it must update the existing row, never add a second one.
    s.applyBackendMessage(ev(3, Ev.AgentMessage, userMsg('m2', 'hello', 2)))
    expect(s.state.agent.messages).toHaveLength(1)
    expect(s.state.agent.messages[0].id).toBe('m2')
  })

  it('keeps distinct user messages (dedupe is by id, not by content)', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1, []))
    s.applyBackendMessage(ev(2, Ev.AgentMessage, userMsg('m2', 'same text', 2)))
    s.applyBackendMessage(ev(3, Ev.AgentMessage, userMsg('m3', 'same text', 3)))
    expect(userRows(s)).toHaveLength(2)
  })

  it('resync after a seq gap: rebuilt history + replayed appends do not collide', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(2, [userMsg('m1', 'hi', 1)]))
    s.applyBackendMessage(ev(3, Ev.AgentMessage, userMsg('m2', 'provider/model selector', 3)))

    // A seq gap means missed state: the store must resync, not apply.
    const resync = vi.fn()
    s.resync = resync
    s.applyBackendMessage(ev(9, Ev.AgentStatusChanged, { status: 'error' }))
    expect(resync).toHaveBeenCalledOnce()

    // The snapshot rebuilds history with its own ids ("h*" from
    // parsePiMessages) — different from the live "m*" ids the store already
    // holds. It replaces the list wholesale; nothing merges, nothing collides.
    s.applyBackendMessage(
      snap(9, [userMsg('h1', 'hi', 1), userMsg('h2', 'provider/model selector', 3)]),
    )
    expect(userRows(s)).toHaveLength(2)

    // The pre-gap append is now stale (seq <= snapshot seq) and must be
    // dropped, not appended beside the rebuilt "h2" row.
    s.applyBackendMessage(ev(3, Ev.AgentMessage, userMsg('m2', 'provider/model selector', 3)))
    expect(userRows(s)).toHaveLength(2)
    expect(s.state.agent.messages.map((m) => m.id)).toEqual(['h1', 'h2'])
  })

  it('the timeline renders one row per user message after replays', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1, []))
    const append = ev(2, Ev.AgentMessage, userMsg('m2', 'hello', 2))
    for (let i = 0; i < 5; i++) s.applyBackendMessage(append) // 5x redelivery
    const entries = buildTimeline(s.state.agent.messages, s.state.agent.toolCalls)
    expect(entries.filter((e) => e.kind === 'user')).toHaveLength(1)
  })
})