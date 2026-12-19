// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendClient } from '../../backend'
import { Cmd, Ev, type AuthStatusResult } from '../../protocol'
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
  messageHandler: () => ((msg: { type: string; name: string }) => void) | null
}

/** Shared default command implementation (mirrors the beforeEach mock). */
function baseCommand(name: string, payload?: { provider?: string }) {
  if (name === Cmd.AuthStatus) return Promise.resolve({ ok: true, payload: STATUS })
  if (name === Cmd.AuthModels) {
    return Promise.resolve({ ok: true, payload: { models: MODELS[payload?.provider ?? ''] ?? [] } })
  }
  if (name === Cmd.SettingsGet) return Promise.resolve({ ok: true, payload: { yaml: BASE_YAML } })
  if (name === Cmd.SettingsSave) return Promise.resolve({ ok: true, payload: { valid: true, problems: [] } })
  return Promise.reject(new Error(`unexpected command: ${name}`))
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
    const messageHandlerRef: { current: ((msg: { type: string; name: string }) => void) | null } = { current: null }
    const client = {
      command,
      onMessage: vi.fn((handler: (msg: { type: string; name: string }) => void) => {
        messageHandlerRef.current = handler
        return () => {}
      }),
    } as unknown as BackendClient

    const button = () => container.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement
    const search = () => container.querySelector('input[role="combobox"]') as HTMLInputElement
    const listbox = () => container.querySelector('[role="listbox"]') as HTMLElement | null
    const optionTexts = () =>
      [...(listbox()?.querySelectorAll('[role="option"]') ?? [])].map((el) => el.textContent ?? '')

    h = {
      client,
      command,
      container,
      button,
      search,
      listbox,
      optionTexts,
      messageHandler: () => messageHandlerRef.current,
    }
  })

  afterEach(() => {
    act(() => root.unmount())
    h.container.remove()
    store.setAuthStatus(null)
    store.clearAuthModels()
    store.set({ settingsDraft: null, thinkingLevel: '', notifications: [] })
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

  it('Enter pick returns focus to the button', async () => {
    await render()
    await open()
    await act(async () => {
      key(h.search(), 'Enter')
    })
    expect(h.listbox()).toBeNull() // the popover closes on pick
    expect(document.activeElement).toBe(h.button())
  })

  it('a failed fetch is not cached as "no models listed" — reopening retries', async () => {
    await render()
    // Make the openai fetch reject (anthropic is already cached from warm-up).
    h.command.mockImplementation((name: string, payload?: { provider?: string }) => {
      if (name === Cmd.AuthModels && payload?.provider === 'openai') return Promise.reject(new Error('boom'))
      return baseCommand(name, payload)
    })
    await open()
    await act(async () => {})

    // Not cached: the openai group still shows the loading state, and the
    // failure surfaces as a notification.
    expect(store.state.auth.modelsByProvider.openai).toBeUndefined()
    const openaiGroup = [...(h.listbox()?.querySelectorAll('[role="group"]') ?? [])].find(
      (g) => g.getAttribute('aria-label') === 'OpenAI',
    )
    expect(openaiGroup?.textContent).toContain('loading…')
    expect(store.state.notifications.some((n) => n.level === 'error' && n.message.includes('openai'))).toBe(true)

    // Close and re-open: a fresh fetch is issued (the entry was never cached).
    await act(async () => {
      key(h.search(), 'Escape')
    })
    expect(store.state.auth.modelsByProvider.openai).toBeUndefined()

    // Swap in a successful openai fetch for the retry (base behavior).
    h.command.mockImplementation(baseCommand)
    const openaiCallsBefore = h.command.mock.calls.filter((c) => c[0] === Cmd.AuthModels && c[1]?.provider === 'openai').length
    await open()
    await act(async () => {})
    const openaiCallsAfter = h.command.mock.calls.filter((c) => c[0] === Cmd.AuthModels && c[1]?.provider === 'openai').length
    expect(openaiCallsAfter).toBeGreaterThan(openaiCallsBefore)
    // The retry cached the models, so the option is listed.
    expect(store.state.auth.modelsByProvider.openai).toBeDefined()
    expect(h.optionTexts().join(' ')).toContain('GPT-4o')
  })

  it('a late auth.models response after settings.changed does not repopulate the cache', async () => {
    await render()
    // Hold the openai fetch in flight.
    let resolveOpenai: (resp: { ok: boolean; payload: { models: { id: string; name: string; provider: string }[] } }) => void = () => {}
    const pending = new Promise((resolve) => {
      resolveOpenai = resolve
    })
    h.command.mockImplementation((name: string, payload?: { provider?: string }) => {
      if (name === Cmd.AuthModels && payload?.provider === 'openai') return pending as Promise<{ ok: boolean; payload: { models: { id: string; name: string; provider: string }[] } }>
      return baseCommand(name, payload)
    })
    await open()
    await act(async () => {})
    const generationBefore = store.state.auth.modelsGeneration

    // settings.changed wipes the cache and bumps the generation.
    await act(async () => {
      h.messageHandler()?.({ type: 'event', name: Ev.SettingsChanged })
    })
    expect(store.state.auth.modelsGeneration).toBeGreaterThan(generationBefore)

    // The late response from the pre-wipe fetch must be dropped.
    resolveOpenai({ ok: true, payload: { models: MODELS.openai } })
    await act(async () => {})
    expect(store.state.auth.modelsByProvider.openai).toBeUndefined()

    // The only entry allowed to land is a fresh post-wipe fetch — the mount
    // warm effect fires again once status re-resolves (never the pre-wipe one).
    expect(store.state.auth.modelsByProvider.anthropic?.length).toBe(2)
  })
})
