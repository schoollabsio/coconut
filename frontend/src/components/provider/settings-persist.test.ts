import { beforeEach, describe, expect, it } from 'vitest'
import { persistSettingsPatch, saveFailureMessage } from './settings-persist'
import type { BackendClient } from '../../backend'
import { Cmd, type CommandResponse } from '../../protocol'
import { store } from '../../store'

/** A stateful backend stub keyed by command name, recording every call. */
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

describe('saveFailureMessage', () => {
  it('joins the validator problems when present', () => {
    const msg = saveFailureMessage({
      payload: {
        valid: false,
        problems: [
          { severity: 'error', message: 'dup key' },
          { severity: 'warning', message: 'loose key' },
        ],
      },
      error: { message: 'settings validation failed' },
    } as never)
    expect(msg).toBe('dup key · loose key')
  })

  it('falls back to the raw error when there are no problems', () => {
    expect(
      saveFailureMessage({
        payload: { valid: false, problems: [] },
        error: { message: 'sidecar refused' },
      } as never),
    ).toBe('sidecar refused')
  })

  it('falls back to the default line, or the given override, when nothing else is available', () => {
    expect(saveFailureMessage({})).toBe('settings save failed')
    expect(saveFailureMessage({}, 'custom line')).toBe('custom line')
  })
})

describe('persistSettingsPatch', () => {
  it('reads fresh YAML, applies the patch, and saves; ok on success', async () => {
    const { client, calls } = stubClient({
      [Cmd.SettingsGet]: ok({ yaml: BASE_YAML }),
      [Cmd.SettingsSave]: ok({ valid: true, problems: [] }),
    })
    expect(await persistSettingsPatch(client, (yaml) => yaml + 'providers:\n')).toEqual({ ok: true })
    expect(calls.map((c) => c.name)).toEqual([Cmd.SettingsGet, Cmd.SettingsSave])
    expect((calls[1].payload as { yaml: string }).yaml).toBe(BASE_YAML + 'providers:\n')
  })

  it('refuses with the read-failure message and never saves when SettingsGet fails', async () => {
    const { client, calls } = stubClient({
      [Cmd.SettingsGet]: {
        type: 'command_response',
        commandId: '1',
        ok: false,
        error: { code: 'x', message: 'read blew up' },
      },
    })
    expect(await persistSettingsPatch(client, (yaml) => yaml)).toEqual({
      ok: false,
      kind: 'read-failure',
      message: 'read blew up',
    })
    expect(calls.map((c) => c.name)).toEqual([Cmd.SettingsGet])
  })

  it('falls back to a generic read-failure line when the error carries none', async () => {
    const { client } = stubClient({
      [Cmd.SettingsGet]: { type: 'command_response', commandId: '1', ok: false },
    })
    expect(await persistSettingsPatch(client, (yaml) => yaml)).toMatchObject({
      kind: 'read-failure',
      message: 'failed to read settings',
    })
  })

  it('refuses as a draft-guard while an unsaved Advanced-pane draft is pending', async () => {
    const { client, calls } = stubClient({
      [Cmd.SettingsGet]: ok({ yaml: BASE_YAML }),
      [Cmd.SettingsSave]: ok({ valid: true, problems: [] }),
    })
    store.state.settingsDraft = 'provider: openai\n'
    try {
      expect(await persistSettingsPatch(client, (yaml) => yaml)).toEqual({
        ok: false,
        kind: 'draft-guard',
        message: 'Save or discard your unsaved changes in Settings → Advanced first',
      })
      expect(calls.map((c) => c.name)).toEqual([Cmd.SettingsGet]) // no save attempted
    } finally {
      store.state.settingsDraft = null
    }
  })

  it('saves when the pending draft matches the fresh on-disk YAML', async () => {
    const { client, calls } = stubClient({
      [Cmd.SettingsGet]: ok({ yaml: BASE_YAML }),
      [Cmd.SettingsSave]: ok({ valid: true, problems: [] }),
    })
    store.state.settingsDraft = BASE_YAML
    expect(await persistSettingsPatch(client, (yaml) => yaml)).toEqual({ ok: true })
    expect(calls.map((c) => c.name)).toEqual([Cmd.SettingsGet, Cmd.SettingsSave])
  })

  it('formats a rejected save via saveFailureMessage', async () => {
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
    expect(await persistSettingsPatch(client, (yaml) => yaml)).toEqual({
      ok: false,
      kind: 'save-failure',
      message: 'provider: required',
    })
  })

  it('serializes every round trip through the one chain — the queued call reads after the first save lands', async () => {
    let current = 'provider: first\n'
    const reads: string[] = []
    const client = {
      command: (name: string, payload?: unknown): Promise<CommandResponse<unknown>> => {
        if (name === Cmd.SettingsGet) {
          reads.push(current)
          return Promise.resolve(ok({ yaml: current }))
        }
        current = (payload as { yaml: string }).yaml
        return Promise.resolve(ok({ valid: true }))
      },
    } as unknown as BackendClient
    await Promise.all([
      persistSettingsPatch(client, (yaml) => yaml + 'a: 1\n'),
      persistSettingsPatch(client, (yaml) => yaml + 'b: 1\n'),
    ])
    // The second call must have read the post-first-save YAML.
    expect(reads.length).toBe(2)
    expect(reads[1]).toContain('a: 1')
    expect(current).toContain('a: 1')
    expect(current).toContain('b: 1')
  })
})
