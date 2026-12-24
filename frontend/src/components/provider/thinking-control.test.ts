// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendClient } from '../../backend'
import { Cmd, Ev, type AuthStatusResult, type BackendMessage } from '../../protocol'
import { store } from '../../store'
import { ThinkingControl } from './thinking-control'

vi.mock('../../backend', () => ({ diagnose: vi.fn(), BackendClient: class {} }))
vi.mock('@wailsio/runtime', () => ({
  Browser: { OpenURL: vi.fn() },
  Events: { On: vi.fn() },
  Call: { ByID: vi.fn() },
}))
vi.mock('../../bindings/github.com/jschool/coconut/index.js', () => ({
  App: { Command: vi.fn(), RequestSnapshot: vi.fn() },
}))

const STATUS: AuthStatusResult = {
  providers: [
    { id: 'anthropic', name: 'Anthropic', oauth: true, apiKey: true, configured: true },
  ],
  credentials: [],
  activeProvider: 'anthropic',
  activeModel: 'anthropic/claude-x',
}

interface Harness {
  client: BackendClient
  command: ReturnType<typeof vi.fn>
  container: HTMLDivElement
  button: () => HTMLButtonElement | null
  menuTexts: () => string[]
  emit: (name: string, payload?: unknown) => Promise<void>
}

describe('ThinkingControl DOM', () => {
  let root: Root
  let h: Harness
  let listener: ((msg: BackendMessage) => void) | undefined
  let seq = 0

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    store.setAuthStatus(STATUS)
    store.set({ thinkingLevel: 'off' })

    const command = vi.fn((name: string) => {
      if (name === Cmd.AgentThinkingGet) {
        return Promise.resolve({ ok: true, payload: { level: 'off', levels: ['off', 'high'] } })
      }
      return Promise.reject(new Error(`unexpected command: ${name}`))
    })
    const client = {
      command,
      onMessage: vi.fn((callback: (msg: BackendMessage) => void) => {
        listener = callback
        return () => {
          listener = undefined
        }
      }),
    } as unknown as BackendClient

    h = {
      client,
      command,
      container,
      button: () => container.querySelector('button') as HTMLButtonElement | null,
      menuTexts: () => [...container.querySelectorAll('button')].slice(1).map((el) => el.textContent ?? ''),
      emit: async (name, payload) => {
        await act(async () => {
          listener?.({
            type: 'event',
            seq: ++seq,
            name,
            payload,
            timestamp: Date.now(),
          })
        })
        await act(async () => {})
      },
    }
  })

  afterEach(() => {
    act(() => root.unmount())
    h.container.remove()
    listener = undefined
    store.setAuthStatus(null)
    store.set({ thinkingLevel: '' })
    vi.restoreAllMocks()
  })

  async function render() {
    await act(async () => {
      root.render(createElement(ThinkingControl, { client: h.client }))
    })
    await act(async () => {})
  }

  async function clickMain() {
    await act(async () => {
      h.button()?.click()
    })
    await act(async () => {})
  }

  it('retries a failed request for the same model', async () => {
    let getCalls = 0
    h.command.mockImplementation((name: string) => {
      if (name === Cmd.AgentThinkingGet) {
        getCalls += 1
        if (getCalls === 1) {
          return Promise.resolve({ ok: false, error: { code: 'pi_not_running', message: 'agent sidecar is not running' } })
        }
        return Promise.resolve({ ok: true, payload: { level: 'off', levels: ['off', 'high'] } })
      }
      return Promise.reject(new Error(`unexpected command: ${name}`))
    })

    await render()
    expect(h.button()?.getAttribute('aria-label')).toBe('Retry thinking levels')
    expect(getCalls).toBe(1)

    await clickMain()
    expect(getCalls).toBe(2)
    expect(h.button()?.getAttribute('aria-haspopup')).toBe('menu')
    await clickMain()
    expect(h.menuTexts()).toContain('high')
  })

  it('hides the control for a successful empty level list', async () => {
    h.command.mockImplementation((name: string) => {
      if (name === Cmd.AgentThinkingGet) {
        return Promise.resolve({ ok: true, payload: { level: 'off', levels: [] } })
      }
      return Promise.reject(new Error(`unexpected command: ${name}`))
    })

    await render()
    expect(h.button()).toBeNull()
    expect(h.command).toHaveBeenCalledTimes(1)
  })

  it('keeps an Off-only level list selectable', async () => {
    h.command.mockImplementation((name: string) => {
      if (name === Cmd.AgentThinkingGet) {
        return Promise.resolve({ ok: true, payload: { level: 'off', levels: ['off'] } })
      }
      return Promise.reject(new Error(`unexpected command: ${name}`))
    })

    await render()
    await clickMain()
    expect(h.menuTexts()).toHaveLength(1)
    expect(h.menuTexts()[0]).toContain('off')
  })

  it('treats a malformed successful response as retryable', async () => {
    h.command.mockImplementation((name: string) => {
      if (name === Cmd.AgentThinkingGet) {
        return Promise.resolve({ ok: true, payload: { level: 'off' } })
      }
      return Promise.reject(new Error(`unexpected command: ${name}`))
    })

    await render()
    expect(h.button()?.getAttribute('aria-label')).toBe('Retry thinking levels')
  })

  it.each([Ev.SessionRestored, Ev.AgentModelChanged])('invalidates levels after %s', async (eventName) => {
    let getCalls = 0
    h.command.mockImplementation((name: string) => {
      if (name === Cmd.AgentThinkingGet) {
        getCalls += 1
        return Promise.resolve({ ok: true, payload: { level: 'off', levels: getCalls === 1 ? ['off'] : ['off', 'high'] } })
      }
      return Promise.reject(new Error(`unexpected command: ${name}`))
    })

    await render()
    expect(getCalls).toBe(1)
    await h.emit(eventName)
    expect(getCalls).toBe(2)
    await clickMain()
    expect(h.menuTexts()).toContain('high')
  })

  it('ignores a stale response after same-model invalidation', async () => {
    let getCalls = 0
    let resolveFirst: ((value: unknown) => void) | undefined
    h.command.mockImplementation((name: string) => {
      if (name === Cmd.AgentThinkingGet) {
        getCalls += 1
        if (getCalls === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve({ ok: true, payload: { level: 'off', levels: ['high'] } })
      }
      return Promise.reject(new Error(`unexpected command: ${name}`))
    })

    await render()
    expect(getCalls).toBe(1)
    await h.emit(Ev.SessionRestored)
    expect(getCalls).toBe(2)

    await act(async () => {
      resolveFirst?.({ ok: true, payload: { level: 'off', levels: ['old'] } })
    })
    await act(async () => {})
    await clickMain()
    expect(h.menuTexts()).toEqual(['high'])
  })

  it('ignores a stale response after the selected model changes', async () => {
    let getCalls = 0
    let resolveFirst: ((value: unknown) => void) | undefined
    h.command.mockImplementation((name: string) => {
      if (name === Cmd.AgentThinkingGet) {
        getCalls += 1
        if (getCalls === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve({ ok: true, payload: { level: 'off', levels: ['high'] } })
      }
      return Promise.reject(new Error(`unexpected command: ${name}`))
    })

    await render()
    expect(getCalls).toBe(1)
    await act(async () => {
      store.setAuthStatus({ ...STATUS, activeModel: 'anthropic/claude-y' })
    })
    await act(async () => {})
    expect(getCalls).toBe(2)

    await act(async () => {
      resolveFirst?.({ ok: true, payload: { level: 'off', levels: ['off', 'old'] } })
    })
    await act(async () => {})
    await clickMain()
    expect(h.menuTexts()).toEqual(['high'])
  })
})
