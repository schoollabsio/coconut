import { describe, expect, it, vi } from 'vitest'
import { saveProviderModel } from './components/provider/apply-provider-model'
import type { BackendClient } from './backend'
import { Cmd, type CommandResponse } from './protocol'

describe('structured provider selection', () => {
  it('never reads or writes raw settings YAML', async () => {
    const command = vi.fn(() =>
      Promise.resolve({
        type: 'command_response',
        commandId: '1',
        ok: true,
        payload: {} as never,
      } as CommandResponse<unknown>),
    )
    const client = { command } as unknown as BackendClient
    expect(await saveProviderModel(client, 'openai', 'gpt-4o')).toBeNull()
    expect(command).toHaveBeenCalledTimes(1)
    expect(command).toHaveBeenCalledWith(Cmd.ConfigurationSelect, { provider: 'openai', model: 'gpt-4o' })
    expect(command).not.toHaveBeenCalledWith(Cmd.SettingsGet, expect.anything())
    expect(command).not.toHaveBeenCalledWith(Cmd.SettingsSave, expect.anything())
  })
})
