// @vitest-environment happy-dom
//
// use-update.test.ts — the bootstrap hook (issue #103): app.version applied
// into the store once; update.check fired exactly once, fire-and-forget,
// right after the snapshot lands (no bypassCache); rejection-safe and
// hang-safe — a failed or hung check cannot wedge boot or the UI.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Cmd } from './protocol'
import { store } from './store'
import { initialState } from './store-state'
import { useUpdate } from './use-update'
import type { BackendClient } from './backend'

vi.mock('./backend', () => ({ BackendClient: class {} }))

type CommandFn = (name: string, payload?: unknown) => Promise<{ ok: boolean; payload?: unknown }>

function makeClient(handlers: Partial<Record<string, CommandFn>> = {}) {
  const calls: Array<{ name: string; payload: unknown }> = []
  const command = vi.fn((name: string, payload?: unknown) => {
    calls.push({ name, payload })
    const h = handlers[name]
    if (h) return h(name, payload)
    return Promise.resolve({ ok: true, payload: {} })
  })
  return { client: { command } as unknown as BackendClient, command, calls }
}

function Hook({ client }: { client: BackendClient }) {
  useUpdate(client)
  return null
}

describe('useUpdate', () => {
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

  function render(client: BackendClient) {
    act(() => {
      root.render(createElement(Hook, { client }))
    })
  }

  function callsFor(calls: Array<{ name: string }>, name: string) {
    return calls.filter((c) => c.name === name)
  }

  it('applies the app.version response into the store (once)', async () => {
    const { client, calls } = makeClient({
      [Cmd.AppVersion]: async () => ({ ok: true, payload: { version: 'v1.2.3' } }),
    })
    await act(async () => {
      render(client)
    })
    expect(store.state.version).toBe('v1.2.3')
    expect(callsFor(calls, Cmd.AppVersion)).toHaveLength(1)
  })

  it('does not fire update.check before the snapshot lands', async () => {
    const { client, calls } = makeClient()
    await act(async () => {
      render(client)
    })
    expect(callsFor(calls, Cmd.UpdateCheck)).toHaveLength(0)
  })

  it('fires update.check once, fire-and-forget (no bypassCache), after the snapshot lands', async () => {
    const { client, calls } = makeClient({
      [Cmd.UpdateCheck]: async () => ({
        ok: true,
        payload: { available: true, currentVersion: 'v1.0.0', latestVersion: 'v1.1.0' },
      }),
    })
    await act(async () => {
      render(client)
    })
    // The snapshot lands → connected flips → the check fires.
    await act(async () => {
      store.set({ connected: true })
    })
    expect(callsFor(calls, Cmd.UpdateCheck)).toHaveLength(1)
    expect(calls.find((c) => c.name === Cmd.UpdateCheck)?.payload).toEqual({})
    // The response went through applyUpdateResult (wholesale).
    expect(store.state.update.available).toBe(true)
    expect(store.state.update.latestVersion).toBe('v1.1.0')

    // Further notifications never re-fire it (no auto-retry, once per boot).
    await act(async () => {
      store.set({ agentName: 'Still connected' })
    })
    expect(callsFor(calls, Cmd.UpdateCheck)).toHaveLength(1)
  })

  it('is rejection-safe: a failed version + check leave boot intact', async () => {
    const { client } = makeClient({
      [Cmd.AppVersion]: async () => {
        throw new Error('backend down')
      },
      [Cmd.UpdateCheck]: async () => {
        throw new Error('check failed')
      },
    })
    await act(async () => {
      render(client)
    })
    await act(async () => {
      store.set({ connected: true })
    })
    // Boot completed: the render finished, the version fell back to 'dev',
    // and nothing threw.
    expect(container.childNodes).toBeDefined()
    expect(store.state.version).toBe('dev')
  })

  it('is hang-safe: a never-resolving check cannot wedge the UI', async () => {
    const { client } = makeClient({
      [Cmd.AppVersion]: async () => ({ ok: true, payload: { version: 'v2.0.0' } }),
      [Cmd.UpdateCheck]: () => new Promise(() => {}), // hangs forever
    })
    await act(async () => {
      render(client)
    })
    await act(async () => {
      store.set({ connected: true })
    })
    // The app keeps working around the hung check: version applied, store
    // still responsive.
    expect(store.state.version).toBe('v2.0.0')
    store.set({ agentName: 'responsive' })
    expect(store.state.agentName).toBe('responsive')
  })
})