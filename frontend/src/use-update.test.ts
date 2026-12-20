// @vitest-environment happy-dom
//
// use-update.test.ts — the update bootstrap hook (issue #103): fetches
// app.version ONCE into the store (manager-level `version`), fires exactly
// one fire-and-forget update.check (no bypassCache) right after the snapshot
// lands, and is rejection/hang-safe — a hung check can never wedge boot.
import { act, createElement, StrictMode, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendClient } from './backend'
import { Cmd } from './protocol'
import { store } from './store'
import { initialState } from './store-state'
import type { UpdateTarget } from './store-update'
import { fetchAppVersion, runUpdateCheck, useUpdate } from './use-update'

vi.mock('./backend', () => ({ BackendClient: class {} }))

/** Loose stub of the CommandResponse envelope (type/commandId are irrelevant
 *  to the bootstrap — it only reads ok/payload). */
type StubResponse = { ok: boolean; payload?: unknown }

/** Record every (name, payload) and answer from a per-command response map;
 *  a "*" entry answers any command not otherwise listed. */
function makeClient(responses: Record<string, StubResponse | 'hang'> = {}) {
  const calls: Array<{ name: string; payload: unknown }> = []
  const command = vi.fn(async (name: string, payload?: unknown) => {
    calls.push({ name, payload })
    const resp = responses[name] ?? responses['*']
    if (resp === 'hang') return new Promise<StubResponse>(() => {})
    if (resp) return resp
    throw new Error(`unexpected command ${name}`)
  })
  return { client: { command } as unknown as BackendClient, command, calls }
}

function Probe({ client }: { client: BackendClient }): ReactNode {
  useUpdate(client)
  return createElement('div', null, 'booted')
}

/** A minimal UpdateTarget spy (set-only; state unused by the helpers). */
function fakeTarget() {
  return { state: initialState, set: vi.fn() } satisfies UpdateTarget
}

describe('fetchAppVersion', () => {
  it('caches the stamped version into the store target', async () => {
    const target = fakeTarget()
    const { client } = makeClient({ [Cmd.AppVersion]: { ok: true, payload: { version: '1.2.3' } } })
    await fetchAppVersion(client, target)
    expect(target.set).toHaveBeenCalledWith({ version: '1.2.3' })
  })

  it('is rejection-safe: a failed lookup never throws and never sets', async () => {
    const target = fakeTarget()
    const command = vi.fn(async () => Promise.reject(new Error('offline')))
    await fetchAppVersion({ command } as unknown as BackendClient, target)
    expect(target.set).not.toHaveBeenCalled()
  })
})

describe('runUpdateCheck', () => {
  it('applies the response via the shared wholesale helper, no bypassCache', async () => {
    const target = fakeTarget()
    const result = { available: true, currentVersion: '1.0.0', latestVersion: '1.1.0' }
    const { client, calls } = makeClient({ [Cmd.UpdateCheck]: { ok: true, payload: result } })
    await runUpdateCheck(client, target)
    expect(calls).toContainEqual({ name: Cmd.UpdateCheck, payload: {} })
    expect(target.set).toHaveBeenCalledWith({ update: result })
  })

  it('is rejection-safe: a failed check never throws and never applies', async () => {
    const target = fakeTarget()
    const command = vi.fn(async () => Promise.reject(new Error('network down')))
    await runUpdateCheck({ command } as unknown as BackendClient, target)
    expect(target.set).not.toHaveBeenCalled()
  })
})

describe('useUpdate (hook)', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    store.state = { ...initialState }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    root = null as unknown as Root
    container.remove()
  })

  async function render(client: BackendClient) {
    await act(async () => {
      root.render(createElement(Probe, { client }))
    })
  }

  it('caches app.version at mount (before the snapshot lands)', async () => {
    const { client, calls } = makeClient({ [Cmd.AppVersion]: { ok: true, payload: { version: '2.0.1' } } })
    await render(client)
    expect(store.state.version).toBe('2.0.1')
    expect(calls.filter((c) => c.name === Cmd.AppVersion)).toHaveLength(1)
    // No snapshot yet: the check has NOT fired.
    expect(calls.filter((c) => c.name === Cmd.UpdateCheck)).toHaveLength(0)
  })

  it('fires update.check exactly once when the snapshot lands (no bypassCache)', async () => {
    const { client, calls } = makeClient({
      [Cmd.AppVersion]: { ok: true, payload: { version: '2.0.1' } },
      [Cmd.UpdateCheck]: { ok: true, payload: { available: false, currentVersion: '2.0.1' } },
    })
    await render(client)
    await act(async () => {
      store.set({ connected: true }) // the snapshot landed
    })
    expect(calls.filter((c) => c.name === Cmd.UpdateCheck)).toHaveLength(1)
    expect(store.state.update).toEqual({ available: false, currentVersion: '2.0.1' })
    // A second notify (any later state change) must not re-fire the check.
    await act(async () => {
      store.set({ agentName: 'Other' })
    })
    expect(calls.filter((c) => c.name === Cmd.UpdateCheck)).toHaveLength(1)
  })

  it('fires immediately when the snapshot already landed', async () => {
    const { client, calls } = makeClient({
      [Cmd.AppVersion]: { ok: true, payload: { version: '2.0.1' } },
      [Cmd.UpdateCheck]: { ok: true, payload: { available: false, currentVersion: '2.0.1' } },
    })
    store.set({ connected: true })
    await render(client)
    expect(calls.filter((c) => c.name === Cmd.UpdateCheck)).toHaveLength(1)
  })

  it('never wedges boot: a hung check leaves the app rendered and boot complete', async () => {
    const { client } = makeClient({
      [Cmd.AppVersion]: { ok: true, payload: { version: '2.0.1' } },
      [Cmd.UpdateCheck]: 'hang',
    })
    await render(client)
    await act(async () => {
      store.set({ connected: true })
    })
    // The boot marker rendered; the pending check blocks nothing.
    expect(container.textContent).toContain('booted')
    expect(store.state.version).toBe('2.0.1')
    expect(store.state.update.available).toBe(false) // slice untouched
  })

  it('a StrictMode-style double mount still fires each command once', async () => {
    const { client, calls } = makeClient({
      [Cmd.AppVersion]: { ok: true, payload: { version: '2.0.1' } },
      [Cmd.UpdateCheck]: { ok: true, payload: { available: false, currentVersion: '2.0.1' } },
    })
    await act(async () => {
      root.render(
        createElement(StrictMode, null, createElement(Probe, { client })),
      )
    })
    await act(async () => {
      store.set({ connected: true })
    })
    expect(calls.filter((c) => c.name === Cmd.AppVersion)).toHaveLength(1)
    expect(calls.filter((c) => c.name === Cmd.UpdateCheck)).toHaveLength(1)
  })
})

