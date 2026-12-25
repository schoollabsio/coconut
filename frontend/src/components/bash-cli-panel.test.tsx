// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Cmd, type CommandResponse } from '../protocol'
import { store } from '../store'
import { initialState } from '../store-state'
import { BashCliPanel } from './bash-cli-panel'

vi.mock('../backend', () => ({ BackendClient: class {} }))

function ok(response: CommandResponse<unknown>) {
  return response
}

describe('BashCliPanel', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    store.state = {
      ...initialState,
      configuration: {
        provider: '',
        model: '',
        bashWhitelist: ['ls', 'cat'],
        environmentWhitelist: ['runtime'],
      },
    }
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

  async function render(command: (name: string, payload?: unknown) => Promise<CommandResponse<unknown>>) {
    const client = { command } as never
    await act(async () => root.render(createElement(BashCliPanel, { client })))
  }

  it('shows saved entries separately from runtime-only environment entries', async () => {
    await render(vi.fn())
    expect(container.querySelector('textarea')?.value).toBe('ls\ncat')
    expect(container.textContent).toContain('Runtime-only from COCONUT_BASH_WHITELIST')
    expect(container.textContent).toContain('runtime')
  })

  it('tracks configuration that arrives after mount', async () => {
    // An untyped draft follows the store: a late snapshot must not leave the
    // box empty until remount.
    store.state = { ...initialState }
    await render(vi.fn())
    expect(container.querySelector('textarea')?.value).toBe('')
    act(() => {
      store.set({ configuration: { ...initialState.configuration, bashWhitelist: ['ls', 'cat'] } })
    })
    expect(container.querySelector('textarea')?.value).toBe('ls\ncat')
  })

  it('saves trimmed entries through the structured command', async () => {
    const command = vi.fn(() => Promise.resolve(ok({ type: 'command_response', commandId: '1', ok: true } as CommandResponse<unknown>)))
    await render(command)
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(textarea, 'ls\n\n custom ')
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    await act(async () => {
      ;[...container.querySelectorAll('button')].find((button) => button.textContent === 'Save whitelist')?.click()
      await Promise.resolve()
    })
    expect(command).toHaveBeenCalledWith(Cmd.ConfigurationWhitelistSave, { entries: ['ls', 'custom'] })
  })

  it('shows backend errors', async () => {
    const command = vi.fn(() =>
      Promise.resolve({
        type: 'command_response',
        commandId: '1',
        ok: false,
        error: { code: 'validation_failed', message: 'invalid entry' },
      } as CommandResponse<unknown>),
    )
    await render(command)
    await act(async () => {
      ;[...container.querySelectorAll('button')].find((button) => button.textContent === 'Save whitelist')?.click()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('invalid entry')
  })
})
