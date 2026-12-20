// @vitest-environment happy-dom
//
// update-chip.test.tsx — the header chip (issue #103): version at rest,
// update badge when available and not dismissed, dim badge when dismissed
// for the current version, re-show for a strictly newer version, and the
// card's Dismiss path hiding the chip (+ localStorage persistence).
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { store } from '../store'
import { initialState } from '../store-state'
import { DISMISSED_UPDATE_STORAGE_KEY } from '../store-update'
import { UpdateChip } from './update-chip'

vi.mock('../backend', () => ({ BackendClient: class {} }))

/** A BackendClient stub recording every (name, payload) call. */
function makeClient() {
  const calls: Array<{ name: string; payload: unknown }> = []
  const command = vi.fn(async (name: string, payload?: unknown) => {
    calls.push({ name, payload })
    return { ok: true, payload: {} }
  })
  return { client: { command } as unknown as Parameters<typeof UpdateChip>[0]['client'], command, calls }
}

const updateAvailable = {
  available: true,
  currentVersion: 'v1.0.0',
  latestVersion: 'v1.1.0',
  releaseUrl: 'https://example.test/release',
  notes: 'Fixed things.',
}

describe('UpdateChip', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    localStorage.clear()
    store.state = { ...initialState, version: 'v1.0.0' }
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
    const { client } = makeClient()
    act(() => {
      root.render(createElement(UpdateChip, { client }))
    })
    return client
  }

  function updateButton(): HTMLButtonElement | null {
    return document.querySelector('button[aria-label="Update available"]')
  }

  function quietBadge(): HTMLElement | null {
    return container.querySelector('span[title="no update available"]')
  }

  it('renders the stamped version at rest — dim, with no click behavior', () => {
    render()
    expect(container.textContent).toContain('v1.0.0')
    expect(quietBadge()).toBeTruthy()
    expect(updateButton()).toBeNull() // no affordance at rest
  })

  it('renders the update badge (abbreviated current → latest) with the notes tooltip when available', () => {
    store.state = { ...store.state, update: updateAvailable }
    render()
    const btn = updateButton()
    expect(btn).toBeTruthy()
    expect(btn?.textContent).toContain('v1.0.0 → v1.1.0')
    expect(btn?.title).toBe('v1.1.0 — release notes available')
  })

  it('renders the dim badge when dismissed for the current latestVersion', () => {
    store.state = { ...store.state, update: updateAvailable, dismissedUpdateKey: 'v1.1.0' }
    render()
    expect(updateButton()).toBeNull()
    expect(quietBadge()).toBeTruthy()
    expect(container.textContent).toContain('v1.0.0')
  })

  it('re-shows the update badge for a strictly newer latestVersion', () => {
    store.state = {
      ...store.state,
      update: { ...updateAvailable, latestVersion: 'v1.2.0' },
      dismissedUpdateKey: 'v1.1.0',
    }
    render()
    const btn = updateButton()
    expect(btn).toBeTruthy()
    expect(btn?.textContent).toContain('v1.0.0 → v1.2.0')
  })

  it('clicking the badge opens the update card with the release notes', async () => {
    store.state = { ...store.state, update: updateAvailable }
    render()
    await act(async () => {
      updateButton()?.click()
    })
    const card = document.querySelector('[role="dialog"][aria-label="Update available"]')
    expect(card).toBeTruthy()
    expect(card?.textContent).toContain('Fixed things.')
    expect(card?.textContent).toContain('v1.1.0')
  })

  it('the card Dismiss marks the version dismissed (persisted) and hides the chip', async () => {
    store.state = { ...store.state, update: updateAvailable }
    render()
    await act(async () => {
      updateButton()?.click()
    })
    const dismiss = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Dismiss')
    expect(dismiss).toBeTruthy()
    await act(async () => {
      dismiss?.click()
    })
    expect(store.state.dismissedUpdateKey).toBe('v1.1.0')
    expect(localStorage.getItem(DISMISSED_UPDATE_STORAGE_KEY)).toBe('v1.1.0')
    // Card gone; chip quiet for this version.
    expect(document.querySelector('[role="dialog"][aria-label="Update available"]')).toBeNull()
    expect(updateButton()).toBeNull()
    expect(quietBadge()).toBeTruthy()
  })
})