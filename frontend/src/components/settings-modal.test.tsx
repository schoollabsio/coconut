// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendClient } from '../backend'
import { store } from '../store'
import { initialState } from '../store-state'
import { SettingsModal } from './settings-modal'

vi.mock('./provider/provider-panel', () => ({ ProviderPanel: () => <div>Provider panel</div> }))
vi.mock('./bash-cli-panel', () => ({ BashCliPanel: () => <div>Bash panel</div> }))
vi.mock('./settings-updates', () => ({ UpdatesPanel: () => <div>Updates panel</div> }))

function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === text)
}

describe('SettingsModal sidebar', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    store.state = { ...initialState, settingsOpen: true }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    root = null as unknown as Root
    container.remove()
    store.state = { ...initialState }
  })

  it('defaults to Provider and navigates between the structured panels', async () => {
    await act(async () => {
      root.render(createElement(SettingsModal, { client: {} as BackendClient }))
    })
    expect(container.textContent).toContain('Provider panel')
    expect(container.textContent).not.toContain('Advanced')

    await act(async () => {
      buttonByText('Bash / CLI')?.click()
    })
    expect(container.textContent).toContain('Bash panel')

    await act(async () => {
      buttonByText('Updates')?.click()
    })
    expect(container.textContent).toContain('Updates panel')

    await act(async () => {
      buttonByText('Provider')?.click()
    })
    expect(container.textContent).toContain('Provider panel')
  })

  it('shows configuration migration warnings', async () => {
    store.state = {
      ...store.state,
      configuration: { ...store.state.configuration, warning: 'Legacy settings.yaml is invalid' },
    }
    await act(async () => {
      root.render(createElement(SettingsModal, { client: {} as BackendClient }))
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Legacy settings.yaml is invalid')
  })

  it('shows the migration notice without blocking alerts', async () => {
    store.state = {
      ...store.state,
      configuration: {
        ...store.state.configuration,
        notice: 'settings migration: moved 1 API key into the private credential store',
      },
    }
    await act(async () => {
      root.render(createElement(SettingsModal, { client: {} as BackendClient }))
    })
    expect(container.textContent).toContain('settings migration: moved 1 API key')
    // A notice is informational only: it must not render as a blocking alert.
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })
})
