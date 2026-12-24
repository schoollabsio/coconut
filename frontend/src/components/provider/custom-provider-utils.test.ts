import { describe, expect, it } from 'vitest'
import {
  EMPTY_FORM,
  buildSavePayload,
  discoverPayload,
  formFromProvider,
  parseHeaders,
  shouldDiscover,
  validateForm,
} from './custom-provider-utils'
import type { CustomProviderInfo } from '../../protocol'

const provider: CustomProviderInfo = {
  id: 'myproxy',
  name: 'My Proxy',
  baseUrl: 'https://proxy.example.com/v1',
  api: 'openai-completions',
  hasApiKey: true,
  protectedHeaders: ['Authorization'],
  headers: { 'X-Tenant': 'blue' },
  models: [
    { id: 'm1', name: 'm1', provider: 'myproxy', reasoning: false },
    { id: 'm2', name: 'm2', provider: 'myproxy' },
  ],
}

describe('custom-provider form conversion', () => {
  it('does not turn redacted credentials into draft values', () => {
    const form = formFromProvider(provider)
    expect(form.apiKey).toBe('')
    expect(form.hasApiKey).toBe(true)
    expect(form.headersText).toBe('X-Tenant: blue')
    expect(form.models.map((model) => model.reasoning)).toEqual([false, true])
  })

  it('defaults new model Reasoning to on and preserves an explicit off', () => {
    const form = formFromProvider(provider)
    const payload = buildSavePayload(
      { ...form, apiKey: 'sk-new' },
      { Authorization: 'Bearer new', 'X-Tenant': 'blue' },
      [{ id: 'm1' }, { id: 'm2', reasoning: false }],
    )
    expect(payload.apiKey).toBe('sk-new')
    expect(payload.models).toEqual([{ id: 'm1', reasoning: true }, { id: 'm2', reasoning: false }])
  })

  it('round-trips an explicit reasoning off through form and save', () => {
    // The backend list payload now carries an explicit `reasoning: false`;
    // feeding that straight back into the save payload must keep it off
    // instead of defaulting to on.
    const form = formFromProvider(provider)
    const payload = buildSavePayload(form, { 'X-Tenant': 'blue' }, form.models)
    expect(payload.models).toEqual([
      { id: 'm1', name: 'm1', contextWindow: undefined, reasoning: false },
      { id: 'm2', name: 'm2', contextWindow: undefined, reasoning: true },
    ])
  })

  it('uses providerId for saved-credential discovery without sending a token', () => {
    const form = formFromProvider(provider)
    expect(discoverPayload(form, { 'X-Tenant': 'blue' })).toEqual({
      baseUrl: provider.baseUrl,
      api: provider.api,
      providerId: 'myproxy',
      headers: { 'X-Tenant': 'blue' },
    })
  })
})

describe('header and discovery validation', () => {
  it('allows empty models for discovery but rejects blank manual IDs', () => {
    const form = { ...EMPTY_FORM, id: 'proxy', baseUrl: 'https://proxy.example.com/v1' }
    expect(validateForm(form, [])).toBeNull()
    expect(validateForm({ ...form, models: [{ id: '' }] }, [])).toBe('model 1 needs an id')
  })

  it('parses non-secret headers and rejects malformed lines', () => {
    expect(parseHeaders('X-Tenant: blue\nX-Mode: test')).toEqual({ 'X-Tenant': 'blue', 'X-Mode': 'test' })
    expect(parseHeaders('not a header')).toContain('not "Key: value"')
  })

  it('only auto-discovers the two supported API formats', () => {
    const form = { ...formFromProvider(provider), baseUrl: 'https://other.example.com/v1' }
    expect(shouldDiscover(form, provider)).toBe(true)
    expect(shouldDiscover({ ...form, api: 'anthropic-messages' }, provider)).toBe(false)
    expect(shouldDiscover(formFromProvider(provider), provider)).toBe(false)
  })
})
