/**
 * Concurrency regression tests (issue #105 review finding 6): a finishing
 * model discovery must not resurrect a provider that was removed (or its
 * YAML replaced) while discovery was in flight. saveCustomProvider re-checks
 * the entry against the freshest YAML immediately before writing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Cmd } from '../../protocol'
import { store } from '../../store'
import { initialState } from '../../store-state'
import { refreshCustomProviderModels, saveCustomProvider } from './custom-provider-actions'
import type { CustomProviderDraft } from '../../yaml-patch'

vi.mock('../../backend', () => ({ BackendClient: class {} }))

const LIVE_YAML = [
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

const REMOVED_YAML = 'provider: anthropic\nbashWhitelist: [ls]\n'

const ENTRY: CustomProviderDraft = {
  id: 'myproxy',
  baseUrl: 'https://proxy.example.com/v1',
  api: 'openai-completions',
  models: [{ id: 'm1', reasoning: false }],
}

/** A BackendClient stub answering discovery/settings commands from the map;
 *  every (name, payload) call is recorded. */
function makeClient(settingsYaml: string) {
  const calls: Array<{ name: string; payload: unknown }> = []
  let savedYaml: string | null = null
  const command = vi.fn(async (name: string, payload?: unknown) => {
    calls.push({ name, payload })
    switch (name) {
      case Cmd.SettingsGet:
        return { ok: true, payload: { yaml: settingsYaml } }
      case Cmd.CustomProviderDiscover:
        return { ok: true, payload: { models: ['m1', 'm2'] } }
      case Cmd.SettingsSave:
        savedYaml = (payload as { yaml: string }).yaml
        return { ok: true, payload: {} }
      default:
        return { ok: true, payload: {} }
    }
  })
  return {
    client: { command } as unknown as Parameters<typeof refreshCustomProviderModels>[0],
    calls,
    saved: () => savedYaml,
    savedCount: () => calls.filter((c) => c.name === Cmd.SettingsSave).length,
  }
}

describe('refresh vs remove race (finding 6)', () => {
  beforeEach(() => {
    store.state = { ...initialState }
  })
  afterEach(() => {
    store.state = { ...initialState }
  })

  it('does not resurrect a provider removed while discovery was in flight', async () => {
    // Discovery was started against the live YAML; by the time it finishes,
    // the provider is gone from settings.yaml (a concurrent remove landed).
    const stub = makeClient(REMOVED_YAML)
    await refreshCustomProviderModels(stub.client, ENTRY, ['openai-completions'])
    expect(stub.savedCount(), 'a removed provider must not be re-added').toBe(0)
  })

  it('still saves refreshed models when the entry is present', async () => {
    const stub = makeClient(LIVE_YAML)
    await refreshCustomProviderModels(stub.client, ENTRY, ['openai-completions'])
    expect(stub.savedCount()).toBe(1)
    const saved = stub.saved() ?? ''
    expect(saved).toContain('- id: m2')
    expect(saved).toContain('- id: m1')
  })

  it('saveCustomProvider(onlyIfPresent) skips the write for a missing id', async () => {
    const stub = makeClient(REMOVED_YAML)
    const problem = await saveCustomProvider(stub.client, ENTRY, 'myproxy')
    expect(problem).toBeNull()
    expect(stub.savedCount()).toBe(0)
  })

  it('saveCustomProvider writes when the id is present', async () => {
    const stub = makeClient(LIVE_YAML)
    const problem = await saveCustomProvider(stub.client, { ...ENTRY, apiKey: 'sk-new' }, 'myproxy')
    expect(problem).toBeNull()
    expect(stub.savedCount()).toBe(1)
    expect(stub.saved()).toContain('sk-new')
  })
})
