// @vitest-environment happy-dom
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
      hasApiKey: true,
      models: [{ id: 'm1', name: 'm1', reasoning: true, provider: 'myproxy' }],
    },
  ],
  apis: ['openai-completions'],
  builtinIds: ['anthropic'],
}

function ok<T>(payload: T): CommandResponse<unknown> {
  return { type: 'command_response', commandId: '1', ok: true, payload: payload as never }
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === text)
}

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve()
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

  it('holds the lock for the whole structured remove command', async () => {
    let resolveRemove!: (response: CommandResponse<unknown>) => void
    const removeGate = new Promise<CommandResponse<unknown>>((resolve) => {
      resolveRemove = resolve
    })
    const command = vi.fn((name: string): Promise<CommandResponse<unknown>> => {
      if (name === Cmd.CustomProviderList) return Promise.resolve(ok(PROVIDER))
      if (name === Cmd.CustomProviderRemove) return removeGate
      return Promise.resolve(ok({}))
    })
    const client = { command } as never

    await act(async () => root.render(createElement(CustomProvidersSection, { client })))
    expect(buttonByText('Edit')?.disabled).toBe(false)
    expect(buttonByText('Remove')?.disabled).toBe(false)

    await act(async () => {
      buttonByText('Remove')?.click()
    })
    expect(buttonByText('Edit')?.disabled).toBe(true)
    expect(buttonByText('Remove')?.disabled).toBe(true)
    expect(buttonByText('Add provider')?.disabled).toBe(true)
    expect(command).toHaveBeenCalledWith(Cmd.CustomProviderRemove, { id: 'myproxy' })

    await act(async () => {
      resolveRemove(ok({}))
      await flush()
    })
    expect(buttonByText('Edit')?.disabled).toBe(false)
    expect(buttonByText('Remove')?.disabled).toBe(false)
    expect(command).not.toHaveBeenCalledWith(Cmd.SettingsGet, expect.anything())
    expect(command).not.toHaveBeenCalledWith(Cmd.SettingsSave, expect.anything())
  })

  it('shows remove errors and refreshes the list after a failed remove', async () => {
    const command = vi.fn((name: string): Promise<CommandResponse<unknown>> => {
      if (name === Cmd.CustomProviderList) return Promise.resolve(ok(PROVIDER))
      if (name === Cmd.CustomProviderRemove) {
        return Promise.resolve({
          type: 'command_response',
          commandId: 'remove',
          ok: false,
          error: { code: 'validation_failed', message: 'provider: required' },
        } as CommandResponse<unknown>)
      }
      return Promise.resolve(ok({}))
    })
    const client = { command } as never

    await act(async () => root.render(createElement(CustomProvidersSection, { client })))
    await act(async () => {
      buttonByText('Remove')?.click()
      await flush()
    })

    expect(container.querySelector('[role="alert"]')?.textContent).toBe('provider: required')
    expect(command).toHaveBeenCalledTimes(3)
  })

  it('locks the open form while discovery is in flight and defaults Reasoning on', async () => {
    let resolveDiscover!: (response: CommandResponse<unknown>) => void
    const discoverGate = new Promise<CommandResponse<unknown>>((resolve) => {
      resolveDiscover = resolve
    })
    const command = vi.fn((name: string): Promise<CommandResponse<unknown>> => {
      if (name === Cmd.CustomProviderList) return Promise.resolve(ok(PROVIDER))
      if (name === Cmd.CustomProviderDiscover) return discoverGate
      return Promise.resolve(ok({}))
    })
    const client = { command } as never

    await act(async () => root.render(createElement(CustomProvidersSection, { client })))
    await act(async () => {
      buttonByText('Edit')?.click()
    })
    const saveButton = buttonByText('Save changes')
    expect(saveButton?.disabled).toBe(false)

    await act(async () => {
      buttonByText('Refresh models')?.click()
    })
    expect(buttonByText('discovering…')).toBeTruthy()
    expect(saveButton?.disabled).toBe(true)

    await act(async () => {
      resolveDiscover(ok({ models: [{ id: 'm2', name: 'm2', provider: 'myproxy', reasoning: true }] }))
      await flush()
    })
    expect(saveButton?.disabled).toBe(false)
    expect(command).toHaveBeenCalledWith(
      Cmd.CustomProviderSave,
      expect.objectContaining({ models: [{ id: 'm2', name: 'm2', reasoning: true }] }),
    )
    expect(command).not.toHaveBeenCalledWith(Cmd.SettingsGet, expect.anything())
    expect(command).not.toHaveBeenCalledWith(Cmd.SettingsSave, expect.anything())
  })
})
