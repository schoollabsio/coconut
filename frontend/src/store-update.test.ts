/**
 * store-update.test.ts — the update slice through the store pipeline
 * (issue #103): the update.available event handler (wholesale replace via
 * the shared applyUpdateResult helper), the helper itself, and the
 * version-scoped chip dismissal (including its survival across a
 * workspace/session reset).
 */
import { describe, expect, it } from 'vitest'
import { UIStore } from './store'
import { dismissUpdate } from './store-update'
import { Ev, type BackendEvent, type SnapshotMessage } from './protocol'

function snap(seq: number): SnapshotMessage {
  return {
    type: 'snapshot',
    seq,
    state: {
      agentName: 'Agent',
      agentSlug: 'agent',
      workspace: { path: '/ws', name: 'ws' },
      agent: { status: 'idle', messages: [], toolCalls: [] },
      content: null,
      pendingApprovals: [],
      settingsYaml: '',
    },
  }
}

function ev(seq: number, name: string, payload?: unknown): BackendEvent {
  return { type: 'event', seq, name, payload, timestamp: Date.now() }
}

const availableResult = {
  available: true,
  currentVersion: 'v1.0.0',
  latestVersion: 'v1.1.0',
  releaseUrl: 'https://example.test/release',
  notes: 'release notes',
}

describe('update slice (store)', () => {
  it('update.available wholesale-replaces the slice through the sequenced pipeline', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    expect(s.state.update.available).toBe(false)

    s.applyBackendMessage(ev(2, Ev.UpdateAvailable, availableResult))
    expect(s.state.update).toEqual(availableResult)
    expect(s.state.lastBackendSeq).toBe(2)
  })

  it('drops a duplicate/replayed update.available (seq pipeline)', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(5))
    s.applyBackendMessage(ev(6, Ev.UpdateAvailable, availableResult))
    s.applyBackendMessage(ev(6, Ev.UpdateAvailable, { available: false, currentVersion: 'v9' }))
    expect(s.state.update).toEqual(availableResult)
  })

  it('applyUpdateResult replaces wholesale — stale fields from the previous result are gone', () => {
    const s = new UIStore()
    s.applyUpdateResult(availableResult)
    s.applyUpdateResult({ available: false, currentVersion: 'v1.1.0' })
    expect(s.state.update).toEqual({ available: false, currentVersion: 'v1.1.0' })
  })

  it('a snapshot without update resets the slice to the quiet default (backend authoritative)', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyUpdateResult(availableResult)
    s.applyBackendMessage(snap(2)) // old backend: no update carry
    expect(s.state.update.available).toBe(false)
    expect(s.state.update.currentVersion).toBe('dev')
  })

  it('dismissUpdate keys on the current latestVersion and survives a session reset', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyUpdateResult(availableResult)
    dismissUpdate(s)
    expect(s.state.dismissedUpdateKey).toBe('v1.1.0')

    // Workspace/session reset must NOT clear the version-scoped dismissal.
    s.applyBackendMessage(ev(2, Ev.AgentReset))
    expect(s.state.dismissedUpdateKey).toBe('v1.1.0')
  })

  it('a strictly newer latestVersion no longer matches the dismissed key', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap(1))
    s.applyUpdateResult(availableResult)
    dismissUpdate(s)
    s.applyUpdateResult({ ...availableResult, latestVersion: 'v1.2.0' })
    expect(s.state.dismissedUpdateKey).toBe('v1.1.0')
    expect(s.state.update.latestVersion !== s.state.dismissedUpdateKey).toBe(true)
  })
})