// @vitest-environment happy-dom
//
// update-chip.test.tsx — the header update chip (issue #103): the dim
// version badge at rest, the pulsing update badge when available and not
// dismissed, dismissal for the current tag, and re-showing for a strictly
// newer tag. Rendered against the real store singleton (reset per test),
// with the backend client stubbed.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendClient } from '../backend'
import type { UpdateCheckResult } from '../protocol'
import { store } from '../store'
import { initialState } from '../store-state'
import { UpdateChip } from './update-chip'

vi.mock('../backend', () => ({ BackendClient: class {} }))

function makeClient() {
  const calls: Array<{ name: string; payload: unknown }> = []
  const command = vi.fn(async (name: string, payload?: unknown) => {
    calls.push({ name, payload })
    return { ok: true, payload: {} }
  })
  return { client: { command } as unknown as BackendClient, calls }
}

const availableUpdate = (latest: string): UpdateCheckResult => ({
  available: true,
  currentVersion: '1.0.0',
  latestVersion: latest,
  releaseUrl: `https://example.test/releases/${latest}`,
  notes: 'what changed',
  error: '',
})

describe('UpdateChip', () => {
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
      root.render(createElement(UpdateChip, { client }))
    })
  }

  const chip = () => document.querySelector('[data-testid="update-chip"]')

  it('at rest: shows the dim version badge with no click behavior', () => {
    const { client } = makeClient()
    render(client)
    expect(chip()?.getAttribute('title')).toBe('no update available')
    expect(container.textContent).toContain('v1.0.0')
    expect(container.querySelector('button')).toBeNull()
  })

  it('available and not dismissed: update badge with current → latest and tooltip', () => {
    const { client } = makeClient()
    store.set({ update: availableUpdate('1.1.0') })
    render(client)
    expect(chip()?.getAttribute('title')).toBe('1.1.0 — release notes available')
    expect(container.textContent).toContain('v1.0.0 → v1.1.0')
    const badge = container.querySelector<HTMLButtonElement>('button[aria-label="Update available"]')
    expect(badge).toBeTruthy()
  })

  it('clicking the update badge opens the card (Install + Open release page)', async () => {
    const { client } = makeClient()
    store.set({ update: availableUpdate('1.1.0') })
    render(client)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Update available"]')?.click()
    })
    expect(container.textContent).toContain('Open release page')
    expect(container.textContent).toContain('Install')
  })

  it('dismissed for the current tag: dim badge, no card', async () => {
    const { client } = makeClient()
    store.set({ update: availableUpdate('1.1.0'), dismissedUpdateKey: '1.1.0' })
    render(client)
    expect(chip()?.getAttribute('title')).toBe('no update available')
    expect(container.querySelector('button')).toBeNull()
    expect(container.textContent).not.toContain('→')
  })

  it('a strictly newer latestVersion re-shows the chip after dismissal', () => {
    const { client } = makeClient()
    store.set({ update: availableUpdate('1.2.0'), dismissedUpdateKey: '1.1.0' })
    render(client)
    expect(chip()?.getAttribute('title')).toBe('1.2.0 — release notes available')
    expect(container.textContent).toContain('v1.0.0 → v1.2.0')
  })
})