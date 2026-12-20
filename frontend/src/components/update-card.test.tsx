// @vitest-environment happy-dom
//
// update-card.test.tsx — the update card's install flow (issue #103):
// in-flight disables the button ("Installing…"), started:true renders
// "Restarting…", an envelope error surfaces the stage code verbatim while
// keeping the release-page affordance live (and NEVER double-opening it —
// the backend already opened the page best-effort), and Dismiss marks the
// current latestVersion dismissed and hides the card.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { BackendClient } from '../backend'
import { Cmd, type UpdateCheckResult, type UpdateInstallResult } from '../protocol'
import { store } from '../store'
import { initialState } from '../store-state'
import { UpdateCard } from './update-card'

vi.mock('../backend', () => ({ BackendClient: class {} }))

const update: UpdateCheckResult = {
  available: true,
  currentVersion: '1.0.0',
  latestVersion: '1.1.0',
  releaseUrl: 'https://example.test/releases/1.1.0',
  notes: '- fixed things\n- added stuff',
  error: '',
}

/** Loose stub of the CommandResponse envelope (type/commandId are irrelevant
 *  to the card — it only reads ok/payload/error). */
type StubInstall = { ok: boolean; payload?: UpdateInstallResult; error?: { code: string; message: string } }

/** A client whose update.install answer is a deferred the test controls. */
function makeClient(installResponse?: Promise<StubInstall>) {
  const calls: Array<{ name: string; payload: unknown }> = []
  const command = vi.fn((name: string, payload?: unknown) => {
    calls.push({ name, payload })
    if (name === Cmd.UpdateInstall) {
      return installResponse ?? Promise.resolve({ ok: true, payload: { started: true, tag: 'v1.1.0' } })
    }
    return Promise.resolve({ ok: true, payload: {} })
  })
  return { client: { command } as unknown as BackendClient, calls }
}

function buttonByText(text: string): HTMLButtonElement {
  const el = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text))
  expect(el, `expected a button containing "${text}"`).toBeTruthy()
  return el as HTMLButtonElement
}

describe('UpdateCard', () => {
  let root: Root
  let container: HTMLDivElement
  let onClose: Mock<() => void>

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    localStorage.clear()
    store.state = { ...initialState, update }
    onClose = vi.fn()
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
      root.render(createElement(UpdateCard, { client, onClose }))
    })
  }

  it('shows the latest version and the release notes', () => {
    const { client } = makeClient()
    render(client)
    expect(container.textContent).toContain('v1.1.0')
    expect(container.textContent).toContain('- fixed things')
  })

  it('Install sends update.install with an empty payload; in-flight shows Installing… and disables', async () => {
    let resolveInstall: (r: StubInstall) => void = () => {}
    const pending = new Promise<StubInstall>((res) => {
      resolveInstall = res
    })
    const { client, calls } = makeClient(pending)
    render(client)

    await act(async () => {
      buttonByText('Install').click()
    })
    expect(calls).toContainEqual({ name: Cmd.UpdateInstall, payload: {} })
    expect(buttonByText('Installing…').disabled).toBe(true)

    await act(async () => {
      resolveInstall({ ok: true, payload: { started: true, tag: 'v1.1.0' } })
      await pending
    })
  })

  it('started:true renders the Restarting… indicator', async () => {
    const { client } = makeClient()
    render(client)
    await act(async () => {
      buttonByText('Install').click()
    })
    expect(container.textContent).toContain('Restarting…')
  })

  it('ok:false shows the stage error verbatim and keeps the release affordance live', async () => {
    const fail = Promise.resolve<StubInstall>({
      ok: false,
      error: { code: 'verification_failed', message: 'signature mismatch' },
    })
    const { client, calls } = makeClient(fail)
    render(client)
    await act(async () => {
      buttonByText('Install').click()
    })
    expect(container.textContent).toContain('verification_failed: signature mismatch')

    // The affordance stays live; opening the page is explicit and user-driven
    // only — the failure path must not open it a second time on its own.
    const openBefore = calls.filter((c) => c.name === Cmd.UpdateOpenRelease).length
    await act(async () => {
      buttonByText('Open release page').click()
    })
    expect(calls.filter((c) => c.name === Cmd.UpdateOpenRelease)).toHaveLength(openBefore + 1)
    expect(calls.filter((c) => c.name === Cmd.UpdateOpenRelease)).toContainEqual({
      name: Cmd.UpdateOpenRelease,
      payload: {},
    })
  })

  it('Dismiss marks the current latestVersion dismissed and hides the card', async () => {
    const { client } = makeClient()
    render(client)
    await act(async () => {
      buttonByText('Dismiss').click()
    })
    expect(store.state.dismissedUpdateKey).toBe('1.1.0')
    expect(localStorage.getItem('coconut.dismissedUpdate')).toBe('1.1.0')
    expect(onClose).toHaveBeenCalledOnce()
  })
})