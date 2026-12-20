// @vitest-environment happy-dom
//
// settings-updates.test.tsx — the Settings → Updates panel (issue #103):
// the quiet / available / error states, and the pinned force-refresh path
// (Check always sends update.check { bypassCache: true } — the only
// force-refresh surface).
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Cmd } from '../protocol'
import { store } from '../store'
import { initialState } from '../store-state'
import { SettingsUpdatesPanel } from './settings-updates'

vi.mock('../backend', () => ({ BackendClient: class {} }))

function makeClient(responses: Record<string, unknown> = {}) {
  const calls: Array<{ name: string; payload: unknown }> = []
  let resolveCheck: ((value: unknown) => void) | null = null
  let resolveInstall: ((value: unknown) => void) | null = null
  const command = vi.fn((name: string, payload?: unknown) => {
    calls.push({ name, payload })
    if (name === Cmd.UpdateCheck) {
      return new Promise((resolve) => {
        resolveCheck = resolve as (value: unknown) => void
      })
    }
    if (name === Cmd.UpdateInstall) {
      // Deferred by default: the in-flight state persists until resolved.
      return new Promise((resolve) => {
        resolveInstall = resolve as (value: unknown) => void
      })
    }
    return Promise.resolve(responses[name] ?? { ok: true, payload: {} })
  })
  return {
    client: { command } as unknown as Parameters<typeof SettingsUpdatesPanel>[0]['client'],
    command,
    calls,
    resolveCheck: (value: unknown) => resolveCheck?.(value),
    resolveInstall: (value: unknown) => resolveInstall?.(value),
  }
}

const updateAvailable = {
  available: true,
  currentVersion: 'v1.0.0',
  latestVersion: 'v1.1.0',
  releaseUrl: 'https://example.test/release',
  notes: 'Fixed things.',
}

describe('SettingsUpdatesPanel', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    store.state = { ...initialState, version: 'v1.0.0', update: { ...initialState.update } }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    root = null as unknown as Root
    container.remove()
  })

  function render() {
    const { client, calls, resolveCheck, resolveInstall } = makeClient()
    act(() => {
      root.render(createElement(SettingsUpdatesPanel, { client }))
    })
    return { calls, resolveCheck, resolveInstall }
  }

  function buttonByText(text: string): HTMLButtonElement | undefined {
    return [...container.querySelectorAll('button')].find((b) => b.textContent === text)
  }

  it('quiet state: stamped version + "You’re up to date." + an enabled Check button', () => {
    render()
    expect(container.textContent).toContain('v1.0.0')
    expect(container.textContent).toContain("You're up to date.")
    const check = buttonByText('Check for updates')
    expect(check).toBeTruthy()
    expect((check as HTMLButtonElement).disabled).toBe(false)
  })

  it('available state: latest version + status line + live Install / Open release / Check', () => {
    store.state = { ...store.state, update: updateAvailable }
    render()
    expect(container.textContent).toContain('v1.1.0')
    expect(container.textContent).toContain('Available — ready to install')
    expect(buttonByText('Install update')).toBeTruthy()
    expect(buttonByText('Open release page')).toBeTruthy()
    expect(buttonByText('Check for updates')).toBeTruthy()
  })

  it('error state: inline error line + an ENABLED Check button (user-initiated retry)', () => {
    store.state = { ...store.state, update: { available: false, currentVersion: 'v1.0.0', error: 'check_failed' } }
    render()
    expect(container.textContent).toContain('check_failed')
    const check = buttonByText('Check for updates')
    expect(check).toBeTruthy()
    expect((check as HTMLButtonElement).disabled).toBe(false)
    expect(buttonByText('Install update')).toBeUndefined()
  })

  it('force-refresh: Check sends update.check { bypassCache: true } and applies the result wholesale', async () => {
    const { calls, resolveCheck } = render()
    await act(async () => {
      buttonByText('Check for updates')?.click()
    })
    // In flight: the button disables and reports the check.
    expect(buttonByText('Checking…')).toBeTruthy()
    expect(calls).toContainEqual({ name: Cmd.UpdateCheck, payload: { bypassCache: true } })

    await act(async () => {
      resolveCheck({
        ok: true,
        payload: { available: false, currentVersion: 'v1.0.0', latestVersion: '', error: '' },
      })
    })
    expect(store.state.update).toEqual({ available: false, currentVersion: 'v1.0.0', latestVersion: '', error: '' })
    expect(container.textContent).toContain("You're up to date.")
  })

  it('Install sends update.install {} and shows "Installing…" while in flight', async () => {
    store.state = { ...store.state, update: updateAvailable }
    const { calls, resolveInstall } = render()
    await act(async () => {
      buttonByText('Install update')?.click()
    })
    expect(calls).toContainEqual({ name: Cmd.UpdateInstall, payload: {} })
    const installing = buttonByText('Installing…')
    expect(installing).toBeTruthy()
    expect((installing as HTMLButtonElement).disabled).toBe(true)

    await act(async () => {
      resolveInstall({ ok: true, payload: { started: true, tag: 'v1.1.0' } })
    })
    expect(container.textContent).toContain('Restarting…')
  })
})