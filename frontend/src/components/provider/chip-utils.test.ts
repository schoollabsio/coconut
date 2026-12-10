import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  activeSelection,
  chipClass,
  chipLabels,
  dotClass,
  modelClass,
  modelTitle,
  saveSelection,
} from './chip-utils'
import type { BackendClient } from '../../backend'
import { Cmd, type AuthStatusResult } from '../../protocol'

// Isolate the module-level store: pushNotification is captured, and the
// settingsDraft is settable per test. No shared mutable state across tests.
const mocks = vi.hoisted(() => ({
  pushNotification: vi.fn(),
  state: { settingsDraft: null as string | null },
}))

vi.mock('../../store', () => ({
  store: { pushNotification: mocks.pushNotification, state: mocks.state },
}))

const BASE_YAML = 'provider: anthropic\nmodel: claude-x\n'

interface SaveOpts {
  getOk?: boolean
  getErrorMessage?: string
  saveOk?: boolean
  saveErrorMessage?: string
  problems?: { severity: 'error' | 'warning'; message: string }[]
}

function makeClient(yaml: string, opts: SaveOpts = {}) {
  const {
    getOk = true,
    getErrorMessage = 'failed to read settings',
    saveOk = true,
    saveErrorMessage = 'settings save failed',
    problems = [],
  } = opts
  const client = {
    command: vi.fn((name: string) => {
      if (name === Cmd.SettingsGet) {
        return Promise.resolve(
          getOk
            ? { ok: true, payload: { yaml } }
            : { ok: false, error: { code: 'x', message: getErrorMessage } },
        )
      }
      if (name === Cmd.SettingsSave) {
        return Promise.resolve(
          saveOk
            ? { ok: true, payload: { valid: true, problems: [] } }
            : {
                ok: false,
                error: { code: 'x', message: saveErrorMessage },
                payload: { valid: false, problems },
              },
        )
      }
      return Promise.reject(new Error(`unexpected command: ${name}`))
    }),
  }
  return client as unknown as BackendClient & { command: ReturnType<typeof vi.fn> }
}

function statusWith(overrides: Partial<AuthStatusResult> = {}): AuthStatusResult {
  return {
    providers: [
      { id: 'anthropic', name: 'Anthropic', oauth: true, apiKey: true, configured: true },
      { id: 'openai', name: 'OpenAI', oauth: true, apiKey: true, configured: false },
    ],
    credentials: [],
    activeProvider: 'anthropic',
    activeModel: 'anthropic/claude-x:thinking',
    ...overrides,
  }
}

beforeEach(() => {
  mocks.pushNotification.mockClear()
  mocks.state.settingsDraft = null
})

describe('activeSelection', () => {
  it('returns an idle selection when status is null', () => {
    expect(activeSelection(null)).toEqual({
      activeId: '',
      active: null,
      configured: false,
      activeModel: '',
    })
  })

  it('finds the active provider and its configured flag', () => {
    const sel = activeSelection(statusWith())
    expect(sel.activeId).toBe('anthropic')
    expect(sel.active?.id).toBe('anthropic')
    expect(sel.configured).toBe(true)
    expect(sel.activeModel).toBe('anthropic/claude-x:thinking')
  })

  it('reports not configured when the active id matches nothing', () => {
    const sel = activeSelection(statusWith({ activeProvider: 'unknown' }))
    expect(sel.active).toBeNull()
    expect(sel.configured).toBe(false)
  })
})

describe('chipLabels', () => {
  const models = [{ id: 'claude-x', name: 'Claude X', provider: 'anthropic' }]

  it('falls back to the placeholder when no model is set', () => {
    expect(chipLabels('', 'anthropic', models)).toEqual({
      currentModelId: '',
      modelLabel: 'choose model…',
    })
  })

  it('shows the friendly name and the resolved raw id', () => {
    const labels = chipLabels('anthropic/claude-x:thinking', 'anthropic', models)
    expect(labels).toEqual({ currentModelId: 'claude-x', modelLabel: 'Claude X' })
  })

  it('falls back to the stripped raw id when the catalog is empty', () => {
    const labels = chipLabels('anthropic/claude-x:thinking', 'anthropic', [])
    expect(labels).toEqual({ currentModelId: 'claude-x', modelLabel: 'claude-x' })
  })
})

describe('styling helpers', () => {
  it('chipClass fades the chip while busy', () => {
    expect(chipClass(true)).toContain('opacity-60')
    expect(chipClass(false)).not.toContain('opacity-60')
  })

  it('dotClass reflects configured state', () => {
    expect(dotClass(true)).toContain('bg-accent')
    expect(dotClass(false)).toContain('bg-faint')
  })

  it('modelTitle switches between sign-in prompt and model summary', () => {
    expect(modelTitle(true, 'claude-x')).toContain('claude-x')
    expect(modelTitle(false, 'claude-x')).toBe('Sign in to pick a model')
  })

  it('modelClass warns while the session has no model', () => {
    expect(modelClass(true)).toContain('text-mute')
    expect(modelClass(false)).toContain('text-warn')
  })
})

describe('saveSelection', () => {
  it('notifies and does not save when the settings read fails', async () => {
    const client = makeClient(BASE_YAML, { getOk: false, getErrorMessage: 'disk gone' })
    await saveSelection(client, 'anthropic', 'claude-x')
    expect(mocks.pushNotification).toHaveBeenCalledWith('error', 'disk gone')
    expect(client.command).not.toHaveBeenCalledWith(Cmd.SettingsSave, expect.anything())
  })

  it('refuses to save over an unsaved Advanced-pane draft', async () => {
    mocks.state.settingsDraft = 'provider: openai\n'
    const client = makeClient(BASE_YAML)
    await saveSelection(client, 'openai', 'gpt-4o')
    expect(mocks.pushNotification).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Advanced'),
    )
    expect(client.command).not.toHaveBeenCalledWith(Cmd.SettingsSave, expect.anything())
  })

  it('saves through the round trip when there is no pending draft', async () => {
    const client = makeClient(BASE_YAML)
    await saveSelection(client, 'anthropic', 'claude-x')
    expect(client.command).toHaveBeenCalledWith(Cmd.SettingsSave, {
      yaml: expect.stringContaining('provider: anthropic'),
    })
    expect(mocks.pushNotification).not.toHaveBeenCalled()
  })

  it('saves through the round trip when the draft matches the on-disk yaml', async () => {
    mocks.state.settingsDraft = BASE_YAML
    const client = makeClient(BASE_YAML)
    await saveSelection(client, 'anthropic', 'claude-y')
    expect(client.command).toHaveBeenCalledWith(
      Cmd.SettingsSave,
      expect.objectContaining({ yaml: expect.stringContaining('model: claude-y') }),
    )
  })

  it('surfaces validation problems from a failed save', async () => {
    const client = makeClient(BASE_YAML, {
      saveOk: false,
      saveErrorMessage: 'settings save failed',
      problems: [
        { severity: 'error', message: 'dup key' },
        { severity: 'warning', message: 'loose key' },
      ],
    })
    await saveSelection(client, 'anthropic', 'claude-x')
    expect(mocks.pushNotification).toHaveBeenCalledWith('error', 'dup key · loose key')
  })

  it('falls back to the error message when a failed save has no problems', async () => {
    const client = makeClient(BASE_YAML, { saveOk: false, saveErrorMessage: 'sidecar refused' })
    await saveSelection(client, 'anthropic', 'claude-x')
    expect(mocks.pushNotification).toHaveBeenCalledWith('error', 'sidecar refused')
  })
})
