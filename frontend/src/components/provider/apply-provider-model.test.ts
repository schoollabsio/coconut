import { beforeEach, describe, expect, it } from 'vitest'
import { readyToApply, saveProviderModel } from './apply-provider-model'
import type { BackendClient } from '../../backend'
import { Cmd, type CommandResponse } from '../../protocol'
import { store } from '../../store'

/** A BackendClient stub keyed by command name. */
function stubClient(
  handlers: Record<string, CommandResponse<unknown> | (() => CommandResponse<unknown>)>,
) {
  const calls: { name: string; payload: unknown }[] = []
  const client = {
    command: (name: string, payload?: unknown): Promise<CommandResponse<unknown>> => {
      calls.push({ name, payload })
      const h = handlers[name]
      return Promise.resolve((typeof h === 'function' ? h() : h) as CommandResponse<unknown>)
    },
  }
  return { client: client as unknown as BackendClient, calls }
}

const ok = <T>(payload: T): CommandResponse<unknown> => ({
  type: 'command_response',
  commandId: '1',
  ok: true,
  payload: payload as never,
})

const BASE_YAML = 'provider: anthropic\nmodel: claude-x\n'

beforeEach(() => {
  store.state.settingsDraft = null
})

describe('readyToApply', () => {
  it('requires a provider; a model only when the provider lists models', () => {
    expect(readyToApply('', 'claude-x', true)).toBe(false)
    expect(readyToApply('anthropic', '', true)).toBe(false)
    expect(readyToApply('anthropic', 'claude-x', true)).toBe(true)
    // A provider that lists no models still applies, leaving model: unset.
    expect(readyToApply('anthropic', '', false)).toBe(true)
  })
})

describe('saveProviderModel', () => {
  it('reads fresh YAML, patches, and saves; resolves null on success', async () => {
    const { client, calls } = stubClient({
      [Cmd.SettingsGet]: ok({ yaml: BASE_YAML }),
      [Cmd.SettingsSave]: ok({ valid: true, problems: [] }),
    })
    expect(await saveProviderModel(client, 'openai', 'gpt-4o')).toBeNull()
    expect(calls.map((c) => c.name)).toEqual([Cmd.SettingsGet, Cmd.SettingsSave])
    const saved = (calls[1].payload as { yaml: string }).yaml
    expect(saved).toContain('provider: openai')
    expect(saved).toContain('model: gpt-4o')
  })

  it('saves with model unset when the provider lists no models', async () => {
    const { client, calls } = stubClient({
      [Cmd.SettingsGet]: ok({ yaml: BASE_YAML }),
      [Cmd.SettingsSave]: ok({ valid: true, problems: [] }),
    })
    expect(await saveProviderModel(client, 'openai', '')).toBeNull()
    const saved = (calls[1].payload as { yaml: string }).yaml
    // withProviderModel comments out a stale model line when no model is chosen.
    expect(saved).toMatch(/^# model:/m)
    expect(saved).not.toMatch(/^model:/m)
  })

  it('regression (#187): refuses with the read-failure message when SettingsGet fails — no stale-base save', async () => {
    // The old behavior saved over a stale caller-supplied YAML copy when the
    // read failed; the round trip must now refuse instead.
    const { client, calls } = stubClient({
      [Cmd.SettingsGet]: {
        type: 'command_response',
        commandId: '1',
        ok: false,
        error: { code: 'x', message: 'read blew up' },
      },
    })
    expect(await saveProviderModel(client, 'openai', 'gpt-4o')).toBe('read blew up')
    // No SettingsSave at all — neither against the failed read nor a fallback base.
    expect(calls.map((c) => c.name)).toEqual([Cmd.SettingsGet])
  })

  it('refuses while an unsaved Advanced-pane draft is pending', async () => {
    const { client, calls } = stubClient({
      [Cmd.SettingsGet]: ok({ yaml: BASE_YAML }),
      [Cmd.SettingsSave]: ok({ valid: true, problems: [] }),
    })
    store.state.settingsDraft = 'provider: openai\n'
    try {
      expect(await saveProviderModel(client, 'openai', 'gpt-4o')).toMatch(
        /unsaved changes in Settings → Advanced/,
      )
      expect(calls.map((c) => c.name)).toEqual([Cmd.SettingsGet]) // no save attempted
    } finally {
      store.state.settingsDraft = null
    }
  })

  it('returns the validator problems when the save is rejected', async () => {
    const { client } = stubClient({
      [Cmd.SettingsGet]: ok({ yaml: BASE_YAML }),
      [Cmd.SettingsSave]: {
        type: 'command_response',
        commandId: '1',
        ok: false,
        payload: { valid: false, problems: [{ severity: 'error', message: 'provider: required' }] },
        error: { code: 'validation_failed', message: 'settings validation failed' },
      },
    })
    expect(await saveProviderModel(client, 'openai', 'gpt-4o')).toBe('provider: required')
  })
})
