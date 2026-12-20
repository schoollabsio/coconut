// @vitest-environment happy-dom
//
// custom-providers.test.tsx — mutation-lock regression tests (issue #105
// review finding): the Custom providers section uses ONE mutation lock. While
// a settings round trip (add/edit/remove) or a model discovery is in flight,
// every other provider mutation is disabled — so no two settings.get →
// settings.save cycles can interleave and a stale base can never resurrect a
// removed provider.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Cmd, type CommandResponse, type CustomProviderListResult } from '../../protocol'
import { store } from '../../store'
import { initialState } from '../../store-state'
import { CustomProvidersSection } from './custom-providers'

vi.mock('../../backend', () => ({ BackendClient: class {} }))

const PROVIDER: CustomProviderListResult = {
  providers: [
    {
      id: 'myproxy',
      name: 'My Proxy',
      baseUrl: 'https://proxy.example.com/v1',
      api: 'openai-completions',
      models: [{ id: 'm1', name: 'm1', reasoning: false, provider: 'myproxy' }],
    },
  ],
  apis: ['openai-completions'],
  builtinIds: ['anthropic'],
}

const SETTINGS_YAML = [
  'provider: myproxy',
  'providers:',
  '  myproxy:',
  '    baseUrl: https://proxy.example.com/v1',
  '    api: openai-completions',
  'bashWhitelist: [ls]',
].join('\n')

function ok<T>(payload: T): CommandResponse<unknown> {
  return {
  type: 'command_response',
  commandId: '1',
  ok: true,
    payload: payload as never,
  }
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)
}

describe('CustomProvidersSection mutation lock', () => {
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
    store.state = { ...initialState }
  })

  it('holds the lock for the whole remove round trip (settings.get → settings.save)', async () => {
    let savedYaml: string | null = null
    let resolveGet!: (resp: CommandResponse<unknown>) => void
    const getGate = new Promise<CommandResponse<unknown>>((resolve) => {
      resolveGet = resolve
    })
    const client = {
      command: vi.fn((name: string, payload?: unknown): Promise<CommandResponse<unknown>> => {
        switch (name) {
          case Cmd.CustomProviderList:
            return Promise.resolve(ok(PROVIDER))
          case Cmd.SettingsGet:
            return getGate
          case Cmd.SettingsSave:
            savedYaml = (payload as { yaml: string }).yaml
            return Promise.resolve(ok({ valid: true }))
          default:
            return Promise.resolve(ok({}))
        }
      }),
    } as never

    await act(async () => {
      root.render(createElement(CustomProvidersSection, { client }))
    })
    // Idle: the row's mutations are offered.
    expect(buttonByText('Edit')?.disabled).toBe(false)
    expect(buttonByText('Remove')?.disabled).toBe(false)

    // Fire the remove; its settings.get stays pending until the test resolves.
    await act(async () => {
      buttonByText('Remove')?.click()
    })

    // The single mutation lock: the remove's round trip locks every other
    // provider mutation (this is the review finding — remove used to leave
    // `mutating` false for its whole settings.get → settings.save trip).
    expect(buttonByText('Edit')?.disabled).toBe(true)
    expect(buttonByText('Remove')?.disabled).toBe(true)
    expect(buttonByText('Add provider')?.disabled).toBe(true)

    // Let the round trip finish; the remove saves and the lock releases.
    await act(async () => {
      resolveGet(ok({ yaml: SETTINGS_YAML }))
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })
    expect(savedYaml).not.toContain('myproxy:')
    expect(buttonByText('Edit')?.disabled).toBe(false)
    expect(buttonByText('Remove')?.disabled).toBe(false)
  })

  it('locks the open form\u2019s submit while a model discovery is in flight', async () => {
    let resolveDiscover!: (resp: CommandResponse<unknown>) => void
    const discoverGate = new Promise<CommandResponse<unknown>>((resolve) => {
      resolveDiscover = resolve
    })
    let current = SETTINGS_YAML
    const client = {
      command: vi.fn((name: string, payload?: unknown): Promise<CommandResponse<unknown>> => {
        switch (name) {
          case Cmd.CustomProviderList:
            return Promise.resolve(ok(PROVIDER))
          case Cmd.CustomProviderDiscover:
            return discoverGate
          case Cmd.SettingsGet:
            return Promise.resolve(ok({ yaml: current }))
          case Cmd.SettingsSave:
            current = (payload as { yaml: string }).yaml
            return Promise.resolve(ok({ valid: true }))
          default:
            return Promise.resolve(ok({}))
        }
      }),
    } as never

    await act(async () => {
      root.render(createElement(CustomProvidersSection, { client }))
    })

    // Open the edit form first (the row is still unlocked at idle)…
    await act(async () => {
      buttonByText('Edit')?.click()
    })
    const saveBtn = buttonByText('Save changes')
    expect(saveBtn).toBeTruthy()
    expect(saveBtn?.disabled).toBe(false)

    // …then start a model discovery; it stays pending until the test resolves.
    await act(async () => {
      buttonByText('Refresh models')?.click()
    })
    expect(buttonByText('discovering…')).toBeTruthy()

    // The single mutation lock: the form's submit locks while a discovery is
    // in flight — an edit-submit racing the discovery's settings.save could
    // otherwise write a stale base. (The button flips to its busy label.)
    expect(saveBtn?.disabled).toBe(true)

    // Let discovery + its save finish; the lock releases.
    await act(async () => {
      resolveDiscover(ok({ models: [{ id: 'm1', name: 'm1', reasoning: false, provider: 'myproxy' }] }))
      for (let i = 0; i < 20; i++) await Promise.resolve()
    })
    expect(saveBtn?.disabled).toBe(false)
    expect(buttonByText('Save changes')).toBeTruthy()
  })
})