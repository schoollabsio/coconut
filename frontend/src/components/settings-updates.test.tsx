// @vitest-environment happy-dom
//
// settings-updates.test.tsx — the settings Updates panel (issue #103): the
// no-update ("You're up to date."), available (buttons live) and error
// (inline error line + enabled check) states, and the panel's role as the
// ONLY force-refresh path: Check for updates sends update.check
// { bypassCache: true } and applies the response wholesale.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendClient } from '../backend'
import { Cmd, type UpdateCheckResult } from '../protocol'
import { store } from '../store'
import { initialState } from '../store-state'
import { UpdatesPanel } from './settings-updates'

vi.mock('../backend', () => ({ BackendClient: class {} }))

/** Loose stub of the CommandResponse envelope (type/commandId are irrelevant
 *  to the panel — it only reads ok/payload/error). */
type StubResponse = { ok: boolean; payload?: unknown; error?: { code: string; message: string } }

/** A client that records (name, payload) and answers from a per-command map
 *  (or a custom command implementation, e.g. a deferred promise). */
function makeClient(
  responses: Record<string, StubResponse> = {},
  commandImpl?: (name: string, payload?: unknown) => Promise<StubResponse>,
) {
  const calls: Array<{ name: string; payload: unknown }> = []
  const command = vi.fn(async (name: string, payload?: unknown) => {
    calls.push({ name, payload })
    if (commandImpl) return commandImpl(name, payload)
    return responses[name] ?? { ok: true, payload: {} }
  })
  return { client: { command } as unknown as BackendClient, command, calls }
}

function buttonByText(text: string): HTMLButtonElement {
  const el = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text))
  expect(el, `expected a button containing "${text}"`).toBeTruthy()
  return el as HTMLButtonElement
}

describe('UpdatesPanel', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    localStorage.clear()
    store.state = { ...initialState, version: '1.0.0' }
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
      root.render(createElement(UpdatesPanel, { client }))
    })
  }

  it('no update: shows the version + "You are up to date." and an enabled check', () => {
    const { client } = makeClient()
    render(client)
    expect(container.textContent).toContain('v1.0.0')
    expect(container.textContent).toContain("You're up to date.")
    expect(buttonByText('Check for updates').disabled).toBe(false)
  })

  it('Check for updates is the force-refresh path: update.check { bypassCache: true }', async () => {
    const fresh: UpdateCheckResult = {
      available: true,
      currentVersion: '1.0.0',
      latestVersion: '1.1.0',
      releaseUrl: 'https://example.test/r/1.1.0',
      notes: 'notes',
      error: '',
    }
    const { client, calls } = makeClient({
      [Cmd.UpdateCheck]: { ok: true, payload: fresh },
    })
    render(client)
    await act(async () => {
      buttonByText('Check for updates').click()
    })
    expect(calls).toContainEqual({ name: Cmd.UpdateCheck, payload: { bypassCache: true } })
    // The response replaces the slice wholesale → the panel flips to available.
    expect(store.state.update).toEqual(fresh)
    expect(container.textContent).toContain('v1.1.0')
    expect(container.textContent).toContain('Available — ready to install')
  })

  it('check in flight disables the button', async () => {
    let resolveCheck: (r: StubResponse) => void = () => {}
    const pending = new Promise<StubResponse>((res) => {
      resolveCheck = res
    })
    const { client } = makeClient({}, () => pending)
    render(client)
    await act(async () => {
      buttonByText('Check for updates').click()
    })
    expect(buttonByText('Checking…').disabled).toBe(true)
    await act(async () => {
      resolveCheck({ ok: true, payload: { available: false, currentVersion: '1.0.0' } })
      await pending
    })
  })

  it('available: Install (update.install) and Open release page (update.open_release) are live', async () => {
    const { client, calls } = makeClient({
      [Cmd.UpdateInstall]: { ok: true, payload: { started: true, tag: 'v1.1.0' } },
    })
    store.set({
      update: {
        available: true,
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
        releaseUrl: 'https://example.test/r/1.1.0',
        notes: 'notes',
        error: '',
      },
    })
    render(client)
    expect(container.textContent).toContain('Available — ready to install')
    await act(async () => {
      buttonByText('Install').click()
    })
    expect(calls).toContainEqual({ name: Cmd.UpdateInstall, payload: {} })
    expect(container.textContent).toContain('Restarting…')
    await act(async () => {
      buttonByText('Open release page').click()
    })
    expect(calls).toContainEqual({ name: Cmd.UpdateOpenRelease, payload: {} })
  })

  it('error: shows the backend code verbatim inline with an enabled check button', async () => {
    const { client, calls } = makeClient()
    store.set({ update: { available: false, currentVersion: '1.0.0', error: 'check_failed' } })
    render(client)
    expect(container.textContent).toContain('check_failed')
    const check = buttonByText('Check for updates')
    expect(check.disabled).toBe(false)
    await act(async () => {
      check.click()
    })
    expect(calls).toContainEqual({ name: Cmd.UpdateCheck, payload: { bypassCache: true } })
  })

  it('install failure surfaces the stage error inline', async () => {
    const { client } = makeClient({
      [Cmd.UpdateInstall]: {
        ok: false,
        error: { code: 'download_failed', message: 'network down' },
      },
    })
    store.set({
      update: {
        available: true,
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
        releaseUrl: 'https://example.test/r/1.1.0',
        notes: '',
        error: '',
      },
    })
    render(client)
    await act(async () => {
      buttonByText('Install').click()
    })
    expect(container.textContent).toContain('download_failed: network down')
  })
})