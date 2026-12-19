// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendClient } from '../../backend'
import { Cmd, type AuthStatusResult } from '../../protocol'
import { store } from '../../store'
import { ProviderModelCombobox } from './provider-combobox'

vi.mock('../../backend', () => ({ diagnose: vi.fn(), BackendClient: class {} }))
vi.mock('@wailsio/runtime', () => ({
  Browser: { OpenURL: vi.fn() },
  Events: { On: vi.fn() },
  Call: { ByID: vi.fn() },
}))
vi.mock('../../bindings/github.com/jschool/coconut/index.js', () => ({
  App: { Command: vi.fn(), RequestSnapshot: vi.fn() },
}))

const BASE_YAML = 'provider: anthropic\nmodel: anthropic/claude-x\n'

const STATUS: AuthStatusResult = {
  providers: [
    { id: 'anthropic', name: 'Anthropic', oauth: true, apiKey: true, configured: true },
    { id: 'openai', name: 'OpenAI', oauth: true, apiKey: true, configured: true },
    { id: 'xai', name: 'xAI', oauth: true, apiKey: true, configured: false },
  ],
  credentials: [],
  activeProvider: 'anthropic',
  activeModel: 'anthropic/claude-x',
}

const MODELS: Record<string, { id: string; name: string; provider: string }[]> = {
  anthropic: [
    { id: 'claude-x', name: 'Claude X', provider: 'anthropic' },
    { id: 'claude-y', name: 'claude-y', provider: 'anthropic' },
  ],
  openai: [{ id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' }],
}

interface Harness {
  client: BackendClient
  command: ReturnType<typeof vi.fn>
  container: HTMLDivElement
  button: () => HTMLButtonElement
  search: () => HTMLInputElement
  listbox: () => HTMLElement | null
  optionTexts: () => string[]
}

function type(input: HTMLInputElement, value: string) {
  // Controlled-input trick: set the value through the native setter so React
  // sees the change, then fire the input event its onChange listens for.
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function key(target: EventTarget, k: string) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }))
}

describe('ProviderModelCombobox DOM', () => {
  let root: Root
  let h: Harness

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    // happy-dom does not implement scrollIntoView; the combobox calls it on the
    // highlighted row while the popover is open.
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
    const container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)

    const command = vi.fn((name: string, payload?: { provider?: string }) => {
      if (name === Cmd.AuthStatus) return Promise.resolve({ ok: true, payload: STATUS })
      if (name === Cmd.AuthModels) {
        const models = MODELS[payload?.provider ?? ''] ?? []
        return Promise.resolve({ ok: true, payload: { models } })
      }
      if (name === Cmd.SettingsGet) return Promise.resolve({ ok: true, payload: { yaml: BASE_YAML } })
      if (name === Cmd.SettingsSave) return Promise.resolve({ ok: true, payload: { valid: true, problems: [] } })
      return Promise.reject(new Error(`unexpected command: ${name}`))
    })
    const client = { command, onMessage: vi.fn(() => () => {}) } as unknown as BackendClient

    const button = () => container.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement
    const search = () => container.querySelector('input[role="combobox"]') as HTMLInputElement
    const listbox = () => container.querySelector('[role="listbox"]') as HTMLElement | null
    const optionTexts = () =>
      [...(listbox()?.querySelectorAll('[role="option"]') ?? [])].map((el) => el.textContent ?? '')

    h = { client, command, container, button, search, listbox, optionTexts }
  })

  afterEach(() => {
    act(() => root.unmount())
    h.container.remove()
    store.setAuthStatus(null)
    store.clearAuthModels()
    store.set({ settingsDraft: null, thinkingLevel: '' })
    vi.restoreAllMocks()
  })

  async function render() {
    await act(async () => {
      root.render(createElement(ProviderModelCombobox, { client: h.client }))
    })
    // Let the mount-time auth.status + model-warm fetches settle.
    await act(async () => {})
  }

  async function open() {
    await act(async () => {
      h.button().click()
    })
    await act(async () => {})
  }

  it('shows "<provider> / <model>" from the live session', () => {
    return render().then(() => {
      expect(h.button().textContent).toContain('Anthropic')
      expect(h.button().textContent).toContain('Claude X')
    })
  })

  it('opening fetches models for every signed-in provider and focuses the search field', async () => {
    await render()
    // The active provider was warmed on mount; opening fetches the rest.
    expect(h.command).toHaveBeenCalledWith(Cmd.AuthModels, { provider: 'anthropic' })
    expect(h.listbox()).toBeNull()

    await open()
    expect(h.command).toHaveBeenCalledWith(Cmd.AuthModels, { provider: 'openai' })
    // The unconfigured provider is never fetched.
    expect(h.command).not.toHaveBeenCalledWith(Cmd.AuthModels, { provider: 'xai' })
    expect(document.activeElement).toBe(h.search())
  })

  it('lists every signed-in provider grouped, and the filter narrows the list live', async () => {
    await render()
    await open()
    const groups = [...(h.listbox()?.querySelectorAll('[role="group"]') ?? [])].map((g) => g.getAttribute('aria-label'))
    expect(groups).toEqual(['Anthropic', 'OpenAI'])

    type(h.search(), 'gpt')
    await act(async () => {})
    expect(h.optionTexts().join(' ')).toContain('GPT-4o')
    expect(h.optionTexts().join(' ')).not.toContain('Claude X')

    type(h.search(), 'zzz-no-match')
    await act(async () => {})
    expect(h.optionTexts()).toHaveLength(0)
    expect(h.listbox()?.textContent).toContain('no matches')
  })

  it('Enter picks the highlighted model through settings.save', async () => {
    await render()
    await open()
    type(h.search(), 'gpt')
    await act(async () => {})
    await act(async () => {
      key(h.search(), 'Enter')
    })
    expect(h.listbox()).toBeNull() // the popover closes on pick
    const save = h.command.mock.calls.find((c) => c[0] === Cmd.SettingsSave)
    expect(save).toBeDefined()
    const yaml = (save?.[1] as { yaml: string }).yaml
    expect(yaml).toContain('openai')
    expect(yaml).toContain('gpt-4o')
  })

  it('Escape closes the popover and returns focus to the button', async () => {
    await render()
    await open()
    expect(h.listbox()).not.toBeNull()
    await act(async () => {
      key(h.search(), 'Escape')
    })
    expect(h.listbox()).toBeNull()
    expect(document.activeElement).toBe(h.button())
  })
})