import { describe, expect, it, vi } from 'vitest'
import { removeProvider, saveProvider } from './custom-provider-utils'
import type { BackendClient } from '../../backend'
import { Cmd, type CommandResponse } from '../../protocol'

function clientReturning(response: CommandResponse<unknown>) {
  const command = vi.fn(() => Promise.resolve(response))
  return { client: { command } as unknown as BackendClient, command }
}

const ok = (): CommandResponse<unknown> => ({
  type: 'command_response',
  commandId: '1',
  ok: true,
  payload: {} as never,
})

describe('structured custom-provider persistence', () => {
  it('saves a structured provider without a YAML round trip', async () => {
    const { client, command } = clientReturning(ok())
    const payload = {
      id: 'myproxy',
      baseUrl: 'https://proxy.example.com/v1',
      api: 'openai-completions',
      apiKey: 'sk-new',
      models: [{ id: 'm1', reasoning: true }],
    }
    expect(await saveProvider(client, payload)).toBeNull()
    expect(command).toHaveBeenCalledWith(Cmd.CustomProviderSave, payload)
    expect(command).not.toHaveBeenCalledWith(Cmd.SettingsSave, expect.anything())
  })

  it('removes a provider by id', async () => {
    const { client, command } = clientReturning(ok())
    expect(await removeProvider(client, 'myproxy')).toBeNull()
    expect(command).toHaveBeenCalledWith(Cmd.CustomProviderRemove, { id: 'myproxy' })
  })

  it('returns backend errors', async () => {
    const { client } = clientReturning({
      type: 'command_response',
      commandId: '1',
      ok: false,
      error: { code: 'provider_not_found', message: 'missing provider' },
    })
    expect(await removeProvider(client, 'myproxy')).toBe('missing provider')
  })
})
