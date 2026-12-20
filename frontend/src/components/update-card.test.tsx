// @vitest-environment happy-dom
//
// update-card.test.tsx — the update card's pinned flows (issue #103):
// install in-flight disabling + "Installing…", started:true → "Restarting…",
// ok:false → the stage error with the release-page affordance live (and NO
// automatic re-open — the backend already opened the page), open-release
// command, and the dismiss path.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Cmd } from '../protocol'
import { store } from '../store'
import { initialState } from '../store-state'
import { UpdateCard } from './update-card'

vi.mock('../backend', () => ({ BackendClient: class {} }))

function makeClient(installResponse?: unknown) {
  const calls: Array<{ name: string; payload: unknown }> = []
  let resolveInstall: ((value: unknown) => void) | null = null
  const command = vi.fn((name: string, payload?: unknown) => {
    calls.push({ name, payload })
    if (name === Cmd.UpdateInstall) {
      return new Promise((resolve) => {
        resolveInstall = resolve as (value: unknown) => void
      })
    }
    return Promise.resolve(installResponse ?? { ok: true, payload: {} })
  })
  return {
    client: { command } as unknown as Parameters<typeof UpdateCard>[0]['client'],
    command,
    calls,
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

describe('UpdateCard', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    localStorage.clear()
    store.state = { ...initialState, version: 'v1.0.0', update: updateAvailable }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    root = null as unknown as Root
    container.remove()
  })

  function render(client: Parameters<typeof UpdateCard>[0]['client'], onDismissed = vi.fn()) {
    act(() => {
      root.render(createElement(UpdateCard, { client, onDismissed }))
    })
    return onDismissed
  }

  function buttonByText(text: string): HTMLButtonElement | undefined {
    return [...container.querySelectorAll('button')].find((b) => b.textContent === text)
  }

  it('shows the latest version and the release notes', () => {
    const { client } = makeClient()
    render(client)
    expect(container.textContent).toContain('v1.1.0')
    expect(container.textContent).toContain('Fixed things.')
  })

  it('install: in-flight disables the button and shows "Installing…"', async () => {
    const { client, calls, resolveInstall } = makeClient()
    render(client)
    let installBtn = buttonByText('Install update')
    expect(installBtn).toBeTruthy()
    await act(async () => {
      installBtn?.click()
    })
    installBtn = buttonByText('Installing…')
    expect(installBtn).toBeTruthy()
    expect((installBtn as HTMLButtonElement).disabled).toBe(true)
    expect(calls).toContainEqual({ name: Cmd.UpdateInstall, payload: {} })

    await act(async () => {
      resolveInstall({ ok: true, payload: { started: true, tag: 'v1.1.0' } })
    })
  })

  it('install started:true renders "Restarting…" (the engine quits)', async () => {
    const { client, resolveInstall } = makeClient()
    render(client)
    await act(async () => {
      buttonByText('Install update')?.click()
    })
    await act(async () => {
      resolveInstall({ ok: true, payload: { started: true, tag: 'v1.1.0' } })
    })
    expect(container.textContent).toContain('Restarting…')
    expect(buttonByText('Install update')).toBeUndefined()
  })

  it('install ok:false shows the stage error, keeps the release affordance, and never re-opens the page', async () => {
    const { client, calls, resolveInstall } = makeClient()
    const onDismissed = render(client)
    await act(async () => {
      buttonByText('Install update')?.click()
    })
    await act(async () => {
      resolveInstall({ ok: false, error: { code: 'verification_failed', message: 'signature mismatch' } })
    })
    expect(container.textContent).toContain('verification_failed')
    expect(container.textContent).toContain('signature mismatch')
    // The backend already opened the release page (universal fallback): the
    // frontend must not double-open — it only keeps the affordance live.
    expect(calls.filter((c) => c.name === Cmd.UpdateOpenRelease)).toHaveLength(0)
    expect(buttonByText('Open release page')).toBeTruthy()
    expect(buttonByText('Install update')).toBeTruthy() // retry stays available
    expect(onDismissed).not.toHaveBeenCalled()
  })

  it('Open release page sends update.open_release with no payload', async () => {
    const { client, calls } = makeClient()
    render(client)
    await act(async () => {
      buttonByText('Open release page')?.click()
    })
    expect(calls).toContainEqual({ name: Cmd.UpdateOpenRelease, payload: {} })
  })

  it('Dismiss marks the current latestVersion dismissed and reports it', async () => {
    const { client } = makeClient()
    const onDismissed = render(client)
    await act(async () => {
      buttonByText('Dismiss')?.click()
    })
    expect(store.state.dismissedUpdateKey).toBe('v1.1.0')
    expect(onDismissed).toHaveBeenCalled()
  })
})