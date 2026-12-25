import { beforeEach, describe, expect, it, vi } from 'vitest'
import { activeSelection, chipClass, chipLabels, dotClass, saveSelection } from './chip-utils'
import type { BackendClient } from '../../backend'
import { Cmd, type AuthStatusResult, type CommandResponse } from '../../protocol'

const mocks = vi.hoisted(() => ({ pushNotification: vi.fn() }))
vi.mock('../../store', () => ({ store: { pushNotification: mocks.pushNotification } }))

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

function response(ok: boolean, message = ''): CommandResponse<unknown> {
  return ok
    ? { type: 'command_response', commandId: '1', ok: true, payload: {} as never }
    : { type: 'command_response', commandId: '1', ok: false, error: { code: 'x', message } }
}

function clientReturning(result: CommandResponse<unknown>) {
  const command = vi.fn(() => Promise.resolve(result))
  return { client: { command } as unknown as BackendClient, command }
}

beforeEach(() => mocks.pushNotification.mockClear())

describe('activeSelection', () => {
  it('returns an idle selection when status is null', () => {
    expect(activeSelection(null)).toEqual({ activeId: '', active: null, configured: false, activeModel: '' })
  })

  it('finds the active provider and its configured flag', () => {
    const selection = activeSelection(statusWith())
    expect(selection.activeId).toBe('anthropic')
    expect(selection.active?.id).toBe('anthropic')
    expect(selection.configured).toBe(true)
    expect(selection.activeModel).toBe('anthropic/claude-x:thinking')
  })

  it('reports not configured when the active id matches nothing', () => {
    expect(activeSelection(statusWith({ activeProvider: 'unknown' })).configured).toBe(false)
  })
})

describe('chipLabels', () => {
  const models = [{ id: 'claude-x', name: 'Claude X', provider: 'anthropic' }]

  it('falls back to the placeholder when no model is set', () => {
    expect(chipLabels('', 'anthropic', models)).toEqual({ currentModelId: '', modelLabel: 'choose model…' })
  })

  it('shows the friendly name and resolved raw id', () => {
    expect(chipLabels('anthropic/claude-x:thinking', 'anthropic', models)).toEqual({
      currentModelId: 'claude-x',
      modelLabel: 'Claude X',
    })
  })

  it('falls back to the stripped raw id when the catalog is empty', () => {
    expect(chipLabels('anthropic/claude-x:thinking', 'anthropic', [])).toEqual({
      currentModelId: 'claude-x',
      modelLabel: 'claude-x',
    })
  })
})

describe('styling helpers', () => {
  it('fades the chip while busy', () => expect(chipClass(true)).toContain('opacity-60'))
  it('reflects configured state', () => expect(dotClass(true)).toContain('bg-accent'))
})

describe('saveSelection', () => {
  it('uses configuration.select without a YAML round trip', async () => {
    const { client, command } = clientReturning(response(true))
    await saveSelection(client, 'openai', 'gpt-4o')
    expect(command).toHaveBeenCalledWith(Cmd.ConfigurationSelect, { provider: 'openai', model: 'gpt-4o' })
    expect(mocks.pushNotification).not.toHaveBeenCalled()
  })

  it('notifies backend errors', async () => {
    const { client } = clientReturning(response(false, 'agent is running'))
    await saveSelection(client, 'openai', 'gpt-4o')
    expect(mocks.pushNotification).toHaveBeenCalledWith('error', 'agent is running')
  })
})
