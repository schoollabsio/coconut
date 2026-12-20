import { describe, expect, it } from 'vitest'
import {
  EMPTY_FORM,
  buildDraft,
  discoverPayload,
  draftWithModels,
  editedProvider,
  formFromProvider,
  headersToText,
  parseHeaders,
  shouldDiscover,
  validateForm,
  type DraftForm,
} from './custom-provider-utils'
import type { CustomProviderInfo, CustomProviderListResult } from '../../protocol'
import { removeProvider, upsertProvider } from '../../yaml-patch'

const BUILTINS = ['anthropic', 'openai', 'github-copilot']

function form(overrides: Partial<DraftForm> = {}): DraftForm {
  return {
    ...EMPTY_FORM,
    id: 'myproxy',
    baseUrl: 'https://proxy.example.com/v1',
    ...overrides,
  }
}

describe('parseHeaders', () => {
  it('parses Key: value lines, skipping blanks', () => {
    expect(parseHeaders('X-Tenant: blue\n\nX-Region: eu\n')).toEqual({ 'X-Tenant': 'blue', 'X-Region': 'eu' })
  })

  it('keeps colons inside values', () => {
    expect(parseHeaders('X-Url: https://x.test:8080')).toEqual({ 'X-Url': 'https://x.test:8080' })
  })

  it('rejects lines without a key', () => {
    expect(typeof parseHeaders('garbage')).toBe('string')
    expect(parseHeaders('garbage')).toContain('Key: value')
  })
})

describe('headersToText', () => {
  it('round-trips the map into form lines', () => {
    expect(headersToText({ 'X-Tenant': 'blue' })).toBe('X-Tenant: blue')
    expect(headersToText(undefined)).toBe('')
  })
})

describe('validateForm', () => {
  it('accepts a valid form', () => {
    expect(validateForm(form(), BUILTINS)).toBeNull()
  })

  it('rejects invalid ids', () => {
    expect(validateForm(form({ id: '' }), BUILTINS)).toMatch(/provider id/)
    expect(validateForm(form({ id: 'has space' }), BUILTINS)).toMatch(/provider id/)
  })

  it('rejects shadowing a built-in provider id', () => {
    expect(validateForm(form({ id: 'openai' }), BUILTINS)).toMatch(/built-in/)
  })

  it('rejects non-http(s) base URLs', () => {
    expect(validateForm(form({ baseUrl: 'notaurl' }), BUILTINS)).toMatch(/http\(s\)/)
    expect(validateForm(form({ baseUrl: 'javascript:alert(1)' }), BUILTINS)).toMatch(/http\(s\)/)
  })

  it('rejects malformed header lines', () => {
    expect(validateForm(form({ headersText: 'oops' }), BUILTINS)).toMatch(/Key: value/)
  })
})

describe('buildDraft', () => {
  it('trims and omits empty optional fields', () => {
    const draft = buildDraft(form({ name: '  My proxy  ', apiKey: '  ' }), {}, [{ id: 'm1' }])
    expect(draft).toEqual({
      id: 'myproxy',
      name: 'My proxy',
      baseUrl: 'https://proxy.example.com/v1',
      api: 'openai-completions',
      apiKey: undefined,
      authHeader: undefined,
      headers: undefined,
      extra: undefined,
      models: [{ id: 'm1' }],
    })
  })

  it('drops an empty headers map', () => {
    const draft = buildDraft(form(), {}, [])
    expect(draft.headers).toBeUndefined()
  })
})

describe('formFromProvider', () => {
  it('prefills every field from an existing provider', () => {
    const p: CustomProviderInfo = {
      id: 'myproxy',
      name: 'My proxy',
      baseUrl: 'https://x.test/v1',
      api: 'anthropic-messages',
      apiKey: 'sk-x',
      headers: { 'X-Tenant': 'blue' },
      models: [{ id: 'm1', name: 'm1', provider: 'myproxy', reasoning: true }],
    }
    const f = formFromProvider(p)
    expect(f.editingId).toBe('myproxy')
    expect(f.api).toBe('anthropic-messages')
    expect(f.headersText).toBe('X-Tenant: blue')
    expect(f.models).toEqual([{ id: 'm1', reasoning: true }])
  })

  it('defaults missing optionals', () => {
    const f = formFromProvider({ id: 'bare' })
    expect(f.name).toBe('')
    expect(f.baseUrl).toBe('')
    expect(f.api).toBe('openai-completions')
    expect(f.models).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Passthrough round trip: entry fields the form does not edit (authHeader,
// Extra keys, per-model raw maps) must survive edits — regression for the
// review finding that any UI save silently dropped them.
// ---------------------------------------------------------------------------

describe('passthrough round trip', () => {
  const rawModel = { id: 'm1', name: 'Model One', contextWindow: 32000, reasoning: true }
  const p: CustomProviderInfo = {
    id: 'myproxy',
    name: 'Old name',
    baseUrl: 'https://x.test/v1',
    api: 'openai-completions',
    authHeader: false,
    extra: { contextWindow: 128000 },
    models: [{ id: 'm1', name: 'Model One', provider: 'myproxy', contextWindow: 32000, reasoning: true }],
    rawModels: [rawModel],
  }

  it('formFromProvider carries authHeader, extra and the raw model maps', () => {
    const f = formFromProvider(p)
    expect(f.authHeader).toBe(false)
    expect(f.extra).toEqual({ contextWindow: 128000 })
    expect(f.models).toEqual([{ id: 'm1', reasoning: true, raw: rawModel }])
  })

  it('a display-name-only edit round-trips the whole entry', () => {
    const yaml = [
      'providers:',
      '  myproxy:',
      '    name: Old name',
      '    baseUrl: https://x.test/v1',
      '    api: openai-completions',
      '    authHeader: false',
      '    contextWindow: 128000',
      '    models:',
      '      - id: m1',
      '        name: Model One',
      '        contextWindow: 32000',
      '        reasoning: true',
      '',
    ].join('\n')
    const f = { ...formFromProvider(p), name: 'Renamed' }
    const out = upsertProvider(yaml, buildDraft(f, {}, f.models))
    expect(out).toContain('    name: Renamed')
    expect(out).toContain('    authHeader: false')
    expect(out).toContain('    contextWindow: 128000')
    expect(out).toContain('        name: Model One')
    expect(out).toContain('        reasoning: true')
  })

  it('draftWithModels preserves authHeader/extra (models still replaced wholesale)', () => {
    const draft = draftWithModels(p, [{ id: 'fresh' }])
    expect(draft.authHeader).toBe(false)
    expect(draft.extra).toEqual({ contextWindow: 128000 })
    expect(draft.models).toEqual([{ id: 'fresh' }])
  })

  it('discoverPayload threads authHeader so discovery honors it', () => {
    expect(discoverPayload(formFromProvider(p), {}).authHeader).toBe(false)
    expect(discoverPayload(form(), {}).authHeader).toBeUndefined()
  })
})

describe('shouldDiscover / editedProvider', () => {
  const existing: CustomProviderInfo = {
    id: 'myproxy',
    baseUrl: 'https://proxy.example.com/v1',
    api: 'openai-completions',
  }
  const listResult = (providers: CustomProviderInfo[]): CustomProviderListResult => ({
    providers,
    apis: [],
    builtinIds: [],
  })

  it('discovers on add', () => {
    expect(shouldDiscover(form({ editingId: null }), editedProvider(undefined, null))).toBe(true)
  })

  it('skips discovery when only non-endpoint fields changed on edit', () => {
    // Regression: a display-name-only edit must not replace hand-added
    // models (and their reasoning flags) wholesale.
    const f = form({ editingId: 'myproxy', name: 'Renamed' })
    expect(shouldDiscover(f, editedProvider(listResult([existing]), 'myproxy'))).toBe(false)
  })

  it('discovers when baseUrl or api changed on edit', () => {
    const meta = listResult([existing])
    expect(shouldDiscover(form({ editingId: 'myproxy', baseUrl: 'https://other.test/v1' }), editedProvider(meta, 'myproxy'))).toBe(true)
    expect(shouldDiscover(form({ editingId: 'myproxy', api: 'openai-responses' }), editedProvider(meta, 'myproxy'))).toBe(true)
  })

  it('never discovers for non-discoverable API formats', () => {
    expect(shouldDiscover(form({ editingId: null, api: 'anthropic-messages' }), undefined)).toBe(false)
  })

  it('editedProvider finds the listed provider, else undefined (stale id)', () => {
    expect(editedProvider(listResult([existing]), 'myproxy')?.id).toBe('myproxy')
    expect(editedProvider(listResult([existing]), 'gone')).toBeUndefined()
    expect(editedProvider(null, 'myproxy')).toBeUndefined()
  })
})
// ---------------------------------------------------------------------------
// Backend round trips (stub client)
// ---------------------------------------------------------------------------

import { Cmd, type CommandResponse } from '../../protocol'
import { discover, persist, persistUpsert } from './custom-provider-utils'
import { store } from '../../store'

/** A BackendClient stub keyed by command name. */
function stubClient(handlers: Record<string, CommandResponse<unknown> | (() => CommandResponse<unknown>)>) {
  const calls: { name: string; payload: unknown }[] = []
  const client = {
    command: (name: string, payload?: unknown): Promise<CommandResponse<unknown>> => {
      calls.push({ name, payload })
      const h = handlers[name]
      return Promise.resolve((typeof h === 'function' ? h() : h) as CommandResponse<unknown>)
    },
  }
  return { client: client as never, calls }
}

const ok = <T>(payload: T): CommandResponse<unknown> => ({ type: 'command_response', commandId: '1', ok: true, payload: payload as never })

describe('discover', () => {
  it('returns the discovered models on success', async () => {
    const { client, calls } = stubClient({
      [Cmd.CustomProviderDiscover]: ok({ models: [{ id: 'm1', name: 'm1', provider: '' }] }),
    })
    const out = await discover(client, { baseUrl: 'https://x.test/v1', api: 'openai-completions' })
    expect(out).toEqual({ ok: true, models: [{ id: 'm1', name: 'm1', provider: '' }] })
    expect(calls[0].name).toBe(Cmd.CustomProviderDiscover)
  })

  it('surfaces a backend error as a message', async () => {
    const { client } = stubClient({
      [Cmd.CustomProviderDiscover]: { type: 'command_response', commandId: '1', ok: false, error: { code: 'discover_failed', message: 'GET failed' } },
    })
    expect(await discover(client, { baseUrl: 'https://x.test', api: 'openai-completions' })).toEqual({ ok: false, message: 'GET failed' })
  })

  it('surfaces a throw as a message', async () => {
    const client = { command: () => Promise.reject(new Error('boom')) } as never
    expect(await discover(client, { baseUrl: 'https://x.test', api: 'openai-completions' })).toEqual({ ok: false, message: 'Error: boom' })
  })
})

describe('persist', () => {
  it('reads fresh YAML, patches, and saves; resolves null on success', async () => {
    const { client, calls } = stubClient({
      [Cmd.SettingsGet]: ok({ yaml: 'provider: x\n' }),
      [Cmd.SettingsSave]: ok({ valid: true }),
    })
    const out = await persist(client, (yaml) => yaml + 'providers:\n')
    expect(out).toBeNull()
    expect(calls.map((c) => c.name)).toEqual([Cmd.SettingsGet, Cmd.SettingsSave])
    expect((calls[1].payload as { yaml: string }).yaml).toBe('provider: x\nproviders:\n')
  })

  it('refuses while an unsaved Advanced draft is pending', async () => {
    const { client, calls } = stubClient({
      [Cmd.SettingsGet]: ok({ yaml: 'provider: x\n' }),
      [Cmd.SettingsSave]: ok({ valid: true }),
    })
    store.state.settingsDraft = 'dirty draft'
    try {
      const out = await persist(client, (yaml) => yaml)
      expect(out).toMatch(/unsaved changes in Settings → Advanced/)
      expect(calls.map((c) => c.name)).toEqual([Cmd.SettingsGet]) // no save attempted
    } finally {
      store.state.settingsDraft = null
    }
  })

  it('returns the validator problems when the save is rejected', async () => {
    const { client } = stubClient({
      [Cmd.SettingsGet]: ok({ yaml: 'provider: x\n' }),
      [Cmd.SettingsSave]: {
        type: 'command_response',
        commandId: '1',
        ok: false,
        payload: { valid: false, problems: [{ severity: 'error', message: 'provider: required' }] },
        error: { code: 'validation_failed', message: 'settings validation failed' },
      },
    })
    expect(await persist(client, (yaml) => yaml)).toBe('provider: required')
  })

  it('reports a failed settings read', async () => {
    const { client } = stubClient({
      [Cmd.SettingsGet]: { type: 'command_response', commandId: '1', ok: false, error: { code: 'x', message: 'read blew up' } },
    })
    expect(await persist(client, (yaml) => yaml)).toBe('read blew up')
  })
})

describe('persistUpsert', () => {
  it('applies upsertProvider to the fresh YAML', async () => {
    const { client, calls } = stubClient({
      [Cmd.SettingsGet]: ok({ yaml: 'provider: x\n' }),
      [Cmd.SettingsSave]: ok({ valid: true }),
    })
    const out = await persistUpsert(client, { id: 'p1', baseUrl: 'https://p.test', api: 'openai-completions' })
    expect(out).toBeNull()
    const saved = (calls[1].payload as { yaml: string }).yaml
    expect(saved).toMatch(/^providers:$/m)
    expect(saved).toMatch(/^ {2}p1:$/m)
  })
})

describe('concurrent persist round trips (review finding: remove mutation lock)', () => {
  // A stateful backend stub: settings.get returns the currently saved YAML
  // and settings.save replaces it — a mutation reads, patches and saves.
  function statefulClient(initial: string) {
    let current = initial
    const seenReads: string[] = []
    const command = (name: string, payload?: unknown): Promise<CommandResponse<unknown>> => {
      switch (name) {
        case Cmd.SettingsGet:
          seenReads.push(current)
          return Promise.resolve(ok({ yaml: current }))
        case Cmd.SettingsSave: {
          current = (payload as { yaml: string }).yaml
          return Promise.resolve(ok({ valid: true }))
        }
        default:
          return Promise.resolve(ok({}))
      }
    }
    return { client: { command } as never, current: () => current, seenReads }
  }

  const TWO_PROVIDERS = [
    'provider: anthropic',
    'providers:',
    '  alpha:',
    '    baseUrl: https://alpha.example.com/v1',
    '    api: openai-completions',
    '  beta:',
    '    baseUrl: https://beta.example.com/v1',
    '    api: openai-completions',
    'bashWhitelist: [ls]',
  ].join('\n')

  it('two interleaved removes do not resurrect a provider', async () => {
    // The reviewer's action-level repro: two concurrent remove patches
    // against the same base — without serialization the last save wins with
    // a stale base and the other provider survives.
    const stub = statefulClient(TWO_PROVIDERS)
    await Promise.all([
      persist(stub.client, (yaml) => removeProvider(yaml, 'alpha')),
      persist(stub.client, (yaml) => removeProvider(yaml, 'beta')),
    ])
    expect(stub.current(), 'both removes must land — no resurrection').not.toMatch(/^ {2}alpha:/m)
    expect(stub.current()).not.toMatch(/^ {2}beta:/m)
  })

  it('a mutation queued behind another re-reads the YAML after the first save lands', async () => {
    const stub = statefulClient(TWO_PROVIDERS)
    const removal = persist(stub.client, (yaml) => removeProvider(yaml, 'beta'))
    const upsert = persistUpsert(stub.client, {
      id: 'alpha',
      baseUrl: 'https://alpha.example.com/v1',
      api: 'openai-completions',
      apiKey: 'sk-new',
    })
    await Promise.all([removal, upsert])
    // The second round trip must read the post-remove YAML (beta already
    // gone), so its patch can never write a stale base back.
    expect(stub.seenReads[1]).not.toMatch(/^ {2}beta:/m)
    expect(stub.current()).toContain('sk-new')
    expect(stub.current()).not.toMatch(/^ {2}beta:/m)
  })
})
