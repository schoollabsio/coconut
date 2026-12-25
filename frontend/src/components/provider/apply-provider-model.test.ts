import { describe, expect, it, vi } from 'vitest'
import { readyToApply, saveProviderModel } from './apply-provider-model'
import type { BackendClient } from '../../backend'
import { Cmd, type CommandResponse } from '../../protocol'

function clientReturning(response: CommandResponse<unknown>) {
  const command = vi.fn(() => Promise.resolve(response))
  return { client: { command } as unknown as BackendClient, command }
}

const ok = (payload: unknown = {}): CommandResponse<unknown> => ({
  type: 'command_response',
  commandId: '1',
  ok: true,
  payload: payload as never,
})

describe('readyToApply', () => {
  it('requires a provider and a model when the provider lists models', () => {
    expect(readyToApply('', 'claude-x', true)).toBe(false)
    expect(readyToApply('anthropic', '', true)).toBe(false)
    expect(readyToApply('anthropic', 'claude-x', true)).toBe(true)
    expect(readyToApply('anthropic', '', false)).toBe(true)
  })
})

describe('saveProviderModel', () => {
  it('uses configuration.select without reading or patching YAML', async () => {
    const { client, command } = clientReturning(ok())
    expect(await saveProviderModel(client, 'openai', 'gpt-4o')).toBeNull()
    expect(command).toHaveBeenCalledWith(Cmd.ConfigurationSelect, {
      provider: 'openai',
      model: 'gpt-4o',
    })
    expect(command).not.toHaveBeenCalledWith(Cmd.SettingsGet, expect.anything())
    expect(command).not.toHaveBeenCalledWith(Cmd.SettingsSave, expect.anything())
  })

  it('allows an empty model for providers without a model list', async () => {
    const { client, command } = clientReturning(ok())
    expect(await saveProviderModel(client, 'openai', '')).toBeNull()
    expect(command).toHaveBeenCalledWith(Cmd.ConfigurationSelect, { provider: 'openai', model: '' })
  })

  it('returns backend error messages', async () => {
    const { client } = clientReturning({
      type: 'command_response',
      commandId: '1',
      ok: false,
      error: { code: 'agent_busy', message: 'agent is running' },
    })
    expect(await saveProviderModel(client, 'openai', 'gpt-4o')).toBe('agent is running')
  })
})
