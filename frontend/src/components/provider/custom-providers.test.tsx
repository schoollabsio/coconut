// @vitest-environment happy-dom
//
// custom-providers.test.tsx — concurrency regression test (issue #105 review
// finding 6): the Custom providers list uses ONE mutation lock — while a
// model discovery is in flight, Add / Edit / Remove / submit are locked, so a
// finishing refresh can never upsert a stale entry over a concurrent remove
// or edit.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Cmd, type CustomProviderInfoResult } from '../../protocol'
import { store } from '../../store'
import { initialState } from '../../store-state'
import { CustomProviders } from './custom-providers'

vi.mock('../../backend', () => ({ BackendClient: class {} }))

const YAML = [
  'provider: myproxy',
  'providers:',
  '  myproxy:',
  '    baseUrl: https://proxy.example.com/v1',
  '    api: openai-completions',
  '    models:',
  '      - id: m1',
  '        reasoning: false',
  'bashWhitelist: [ls]',
].join('\n')

const INFO: CustomProviderInfoResult = {
  apis: ['openai-completions'],
  discoverableApis: ['openai-completions'],
  builtinProviders: ['anthropic'],
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)
}

describe('CustomProviders mutation lock', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    store.state = { ...initialState, settingsYaml: YAML }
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

  it('locks Add/Edit/Remove while discovery is in flight', async () => {
    let savedYaml: string | null = null
    let resolveDiscover!: (resp: { ok: true; payload: { models: string[] } }) => void
    const discoverGate = new Promise<{ ok: true; payload: { models: string[] } }>((resolve) => {
      resolveDiscover = resolve
    })
    const client = {
      command: vi.fn(async (name: string, payload?: unknown) => {
        switch (name) {
          case Cmd.CustomProviderDiscover:
            return discoverGate
          case Cmd.SettingsGet:
            return { ok: true, payload: { yaml: YAML } }
          case Cmd.SettingsSave:
            savedYaml = (payload as { yaml: string }).yaml
            return { ok: true, payload: {} }
          default:
            return { ok: true, payload: {} }
        }
      }),
    } as unknown as Parameters<typeof CustomProviders>[0]['client']

    act(() => {
      root.render(createElement(CustomProviders, { client, info: INFO, editRequest: null, onEditHandled: () => {} }))
    })

    // Idle: the actions are offered.
    expect(buttonByText('+ Add')?.disabled).toBe(false)
    expect(buttonByText('Edit')?.disabled).toBe(false)
    expect(buttonByText('Remove')?.disabled).toBe(false)

    // Start discovery — it stays pending until the test resolves it.
    await act(async () => {
      buttonByText('Refresh models')?.click()
    })
    expect(buttonByText('Discovering…')).toBeTruthy()

    // The single mutation lock: every other provider mutation is disabled.
    expect(buttonByText('+ Add')?.disabled).toBe(true)
    expect(buttonByText('Edit')?.disabled).toBe(true)
    expect(buttonByText('Remove')?.disabled).toBe(true)

    // Let discovery finish; the refresh saves and the lock releases.
    await act(async () => {
      resolveDiscover({ ok: true, payload: { models: ['m1', 'm2'] } })
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })
    expect(savedYaml).toContain('- id: m2')
    expect(buttonByText('+ Add')?.disabled).toBe(false)
    expect(buttonByText('Edit')?.disabled).toBe(false)
    expect(buttonByText('Remove')?.disabled).toBe(false)
  })
})
