// @vitest-environment happy-dom
//
// store-update.test.ts — the update slice's rules (issue #103): snapshot
// carry (wholesale + default), the update.available event path through the
// standard store pipeline (dedupe + seq-gap), the single applyUpdateResult
// helper, dismissal persistence, and the chip-visibility predicate.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UIStore } from './store'
import { snapshotPatch } from './store-snapshot'
import { initialState } from './store-state'
import { Ev, type BackendEvent, type SnapshotMessage, type UpdateCheckResult } from './protocol'
import {
  applyUpdateResult,
  dismissUpdate,
  isNewerVersion,
  loadDismissedUpdateKey,
  shouldShowUpdate,
} from './store-update'

function snap(state: Partial<SnapshotMessage['state']> = {}, seq = 7): SnapshotMessage {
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
      settings: { provider: 'anthropic', model: '', bashWhitelist: [] },
      ...state,
    },
  }
}

function ev(seq: number, name: string, payload?: unknown): BackendEvent {
  return { type: 'event', seq, name, payload, timestamp: Date.now() }
}

const availableUpdate = (latest: string): UpdateCheckResult => ({
  available: true,
  currentVersion: '1.0.0',
  latestVersion: latest,
  releaseUrl: `https://example.test/releases/${latest}`,
  notes: 'release notes',
  error: '',
})

describe('snapshotPatch — update slice', () => {
  it('carries the snapshot update wholesale', () => {
    const u = availableUpdate('1.1.0')
    const patch = snapshotPatch(initialState, snap({ update: u }))
    expect(patch.update).toEqual(u)
  })

  it('defaults to available:false when the snapshot has no update (old backend)', () => {
    const patch = snapshotPatch(initialState, snap())
    expect(patch.update?.available).toBe(false)
  })

  it('keeps an update with an empty releaseUrl verbatim (backend truth, not re-derived)', () => {
    const u: UpdateCheckResult = {
      available: true,
      currentVersion: '1.0.0',
      latestVersion: '1.1.0',
      releaseUrl: '',
      notes: '',
      error: '',
    }
    const patch = snapshotPatch(initialState, snap({ update: u }))
    expect(patch.update).toEqual(u)
    expect(patch.update?.releaseUrl).toBe('')
  })

  it('does not touch the local dismissedUpdateKey or the stamped version', () => {
    const prev = { ...initialState, dismissedUpdateKey: '1.1.0', version: '1.0.0' }
    const patch = snapshotPatch(prev, snap({ update: availableUpdate('1.2.0') }))
    expect(patch.dismissedUpdateKey).toBeUndefined()
    expect(patch.version).toBeUndefined()
  })
})

describe('UIStore — update.available event path', () => {
  it('wholesale-replaces the slice from the event payload', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap({ update: { available: false, currentVersion: '1.0.0' } }, 1))
    const u = availableUpdate('1.1.0')
    s.applyBackendMessage(ev(2, Ev.UpdateAvailable, u))
    expect(s.state.update).toEqual(u)
    expect(s.state.lastBackendSeq).toBe(2)
  })

  it('ignores a duplicate/replayed update.available (same seq)', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap({}, 5))
    const u = availableUpdate('1.1.0')
    s.applyBackendMessage(ev(6, Ev.UpdateAvailable, u))
    s.applyBackendMessage(ev(6, Ev.UpdateAvailable, availableUpdate('9.9.9')))
    expect(s.state.update).toEqual(u)
  })

  it('resyncs instead of applying on a seq gap', () => {
    const s = new UIStore()
    const resync = vi.fn()
    s.resync = resync
    s.applyBackendMessage(snap({}, 3))
    s.applyBackendMessage(ev(9, Ev.UpdateAvailable, availableUpdate('1.1.0')))
    expect(resync).toHaveBeenCalledOnce()
    expect(s.state.update.available).toBe(false)
    expect(s.state.lastBackendSeq).toBe(3)
  })
})

describe('applyUpdateResult', () => {
  it('wholesale-replaces the slice via set (no merging, no re-derivation)', () => {
    const set = vi.fn()
    const u = availableUpdate('2.0.0')
    applyUpdateResult({ state: initialState, set }, u)
    expect(set).toHaveBeenCalledWith({ update: u })
  })

  it('over a real UIStore: the check path converges on the same wholesale replace', () => {
    const s = new UIStore()
    const u = availableUpdate('1.4.0')
    applyUpdateResult(s, u)
    expect(s.state.update).toBe(u) // verbatim payload, not a copy
  })
})

describe('dismissal (version-scoped local UI state)', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('dismissUpdate marks the current latestVersion and persists it', () => {
    const s = new UIStore()
    s.applyBackendMessage(snap({ update: availableUpdate('1.1.0') }, 1))
    dismissUpdate(s)
    expect(s.state.dismissedUpdateKey).toBe('1.1.0')
    expect(localStorage.getItem('coconut.dismissedUpdate')).toBe('1.1.0')
    expect(loadDismissedUpdateKey()).toBe('1.1.0')
  })

  it('a dismissed key survives a workspace/session reset (not cleared)', () => {
    const s = new UIStore()
    s.set({ dismissedUpdateKey: '1.1.0' })
    // The AgentReset event path clears session-scoped state; dismissal must not.
    s.applyBackendMessage(ev(2, Ev.AgentReset))
    expect(s.state.dismissedUpdateKey).toBe('1.1.0')
  })

  it('dismissUpdate with no latestVersion is a no-op', () => {
    const s = new UIStore()
    dismissUpdate(s)
    expect(s.state.dismissedUpdateKey).toBeNull()
    expect(localStorage.getItem('coconut.dismissedUpdate')).toBeNull()
  })
})

describe('isNewerVersion', () => {
  it('compares semver parts numerically', () => {
    expect(isNewerVersion('1.0.1', '1.0.0')).toBe(true)
    expect(isNewerVersion('1.1.0', '1.0.9')).toBe(true)
    expect(isNewerVersion('2.0.0', '1.99.99')).toBe(true)
    expect(isNewerVersion('1.0.0', '1.0.1')).toBe(false)
    expect(isNewerVersion('1.0.0', '1.0.0')).toBe(false)
  })

  it('tolerates a leading v and missing trailing parts', () => {
    expect(isNewerVersion('v1.1.0', 'v1.0.0')).toBe(true)
    expect(isNewerVersion('1.1', '1.0.9')).toBe(true)
  })

  it('falls back to string comparison for unparseable tags', () => {
    expect(isNewerVersion('nightly-b', 'nightly-a')).toBe(true)
  })
})

describe('shouldShowUpdate (chip visibility)', () => {
  const resting: UpdateCheckResult = { available: false, currentVersion: '1.0.0' }

  it('hides when no update is available', () => {
    expect(shouldShowUpdate(resting, null)).toBe(false)
  })

  it('shows when available and not dismissed', () => {
    expect(shouldShowUpdate(availableUpdate('1.1.0'), null)).toBe(true)
  })

  it('hides when the exact latestVersion is dismissed', () => {
    expect(shouldShowUpdate(availableUpdate('1.1.0'), '1.1.0')).toBe(false)
  })

  it('re-shows for a strictly newer latestVersion', () => {
    expect(shouldShowUpdate(availableUpdate('1.2.0'), '1.1.0')).toBe(true)
  })

  it('hides when available but no latestVersion is present', () => {
    expect(shouldShowUpdate({ available: true, currentVersion: '1.0.0' }, null)).toBe(false)
  })
})

describe('dismissUpdate helper (standalone target)', () => {
  it('is a no-op without a latestVersion', () => {
    const set = vi.fn()
    dismissUpdate({ state: initialState, set })
    expect(set).not.toHaveBeenCalled()
  })
})