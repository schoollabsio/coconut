import { describe, expect, it } from 'vitest'
import type { CustomProviderInfoResult } from '../../protocol'
import {
  customProviderCardText,
  customProviderRowText,
  draftFromForm,
  emptyForm,
  formatHeadersText,
  isCustomProvider,
  mergeModels,
  parseHeadersText,
  parseModelIdsText,
  validateForm,
} from './custom-provider-fields'

const info: CustomProviderInfoResult = {
  apis: ['openai-completions', 'openai-responses', 'anthropic-messages'],
  discoverableApis: ['openai-completions', 'openai-responses'],
  builtinProviders: ['anthropic', 'openai'],
}

describe('parseHeadersText / formatHeadersText', () => {
  it('parses "Key: value" lines, skipping blanks and comments', () => {
    expect(parseHeadersText('X-Tenant: blue\n\n# note\nOrigin: https://x.example.com')).toEqual({
      'X-Tenant': 'blue',
      Origin: 'https://x.example.com',
    })
    expect(parseHeadersText('')).toBeUndefined()
  })

  it('rejects a line without a colon', () => {
    expect(() => parseHeadersText('nope')).toThrow(/Key: value/)
  })

  it('round-trips through formatHeadersText', () => {
    const headers = { 'X-Tenant': 'blue' }
    expect(parseHeadersText(formatHeadersText(headers))).toEqual(headers)
    expect(formatHeadersText(undefined)).toBe('')
  })
})

describe('parseModelIdsText', () => {
  it('splits lines, trims, drops blanks and duplicates', () => {
    expect(parseModelIdsText(' a \n\nb\na\n')).toEqual(['a', 'b'])
  })
})

describe('mergeModels', () => {
  it('emits bare {id, reasoning:false} and preserves reasoning:true', () => {
    const merged = mergeModels(['a', 'b'], [{ id: 'b', reasoning: true }])
    expect(merged).toEqual([
      { id: 'a', reasoning: false },
      { id: 'b', reasoning: true },
    ])
  })

  it('preserves unmanaged per-model fields of a surviving id', () => {
    const merged = mergeModels(['b', 'c'], [
      { id: 'b', reasoning: true, extraLines: ['        contextWindow: 200000'] },
    ])
    expect(merged).toEqual([
      { id: 'b', reasoning: true, extraLines: ['        contextWindow: 200000'] },
      { id: 'c', reasoning: false },
    ])
  })
})

describe('draftFromForm', () => {
  it('trims, drops empties, and keeps advanced passthrough lines', () => {
    const draft = draftFromForm(
      { ...emptyForm, id: ' p1 ', name: '  ', baseUrl: ' https://x/v1 ', api: 'openai-completions', apiKey: ' k ', headersText: 'X: y' },
      [{ id: 'm', reasoning: false }],
      { id: 'p1', models: [], extraLines: ['    compat:', '      tools: false'] },
    )
    expect(draft).toEqual({
      id: 'p1',
      baseUrl: 'https://x/v1',
      api: 'openai-completions',
      apiKey: 'k',
      headers: { X: 'y' },
      models: [{ id: 'm', reasoning: false }],
      extraLines: ['    compat:', '      tools: false'],
    })
  })
})

describe('validateForm', () => {
  const fields = { ...emptyForm, id: 'myproxy', baseUrl: 'https://x.example.com/v1', api: 'openai-completions' }

  it('accepts a well-formed custom provider', () => {
    expect(validateForm(fields, info.apis, info.builtinProviders, [], null)).toBeNull()
  })

  it('rejects bad ids, built-in ids, duplicates and bad URLs', () => {
    expect(validateForm({ ...fields, id: 'Bad Id' }, info.apis, info.builtinProviders, [], null)).toMatch(/provider id/)
    expect(validateForm({ ...fields, id: 'anthropic' }, info.apis, info.builtinProviders, [], null)).toMatch(/built-in/)
    expect(validateForm(fields, info.apis, info.builtinProviders, ['myproxy'], null)).toMatch(/already exists/)
    expect(validateForm({ ...fields, baseUrl: 'ftp://x' }, info.apis, info.builtinProviders, [], null)).toMatch(/http\(s\)/)
    expect(validateForm({ ...fields, api: 'nope' }, info.apis, info.builtinProviders, [], null)).toMatch(/API format/)
  })

  it('allows an edit to keep its own id', () => {
    expect(validateForm(fields, info.apis, info.builtinProviders, ['myproxy'], 'myproxy')).toBeNull()
  })
})

describe('isCustomProvider', () => {
  const yaml = 'provider: myproxy\nproviders:\n  myproxy:\n    baseUrl: https://x/v1\n    api: openai-completions\n  anthropic:\n    baseUrl: https://proxy/v1\n'

  it('distinguishes custom entries from built-in overrides', () => {
    expect(isCustomProvider(info, yaml, 'myproxy')).toBe(true)
    expect(isCustomProvider(info, yaml, 'anthropic')).toBe(false)
    expect(isCustomProvider(info, yaml, 'ghost')).toBe(false)
    expect(isCustomProvider(null, yaml, 'myproxy')).toBe(false)
  })
})

describe('row/card text', () => {
  it('summarizes a row, with the zero-models warning', () => {
    const row = customProviderRowText({ id: 'p', baseUrl: 'https://x/v1', api: 'openai-completions', models: [] }, true)
    expect(row.title).toBe('p')
    expect(row.summary).toBe('https://x/v1 · openai-completions · 0 models')
    expect(row.warn).toMatch(/no models yet/)
    const row2 = customProviderRowText({ id: 'p', models: [] }, false)
    expect(row2.warn).toMatch(/Settings → Advanced/)
    const row3 = customProviderRowText({ id: 'q', name: 'Q', models: [{ id: 'm', reasoning: false }] }, true)
    expect(row3.title).toBe('Q')
    expect(row3.warn).toBeNull()
  })

  it('labels the selected card by display name, falling back to the id', () => {
    const card = customProviderCardText(undefined, { id: 'p', name: 'P', oauth: false, apiKey: true, configured: true })
    expect(card.label).toBe('P')
    const card2 = customProviderCardText(undefined, { id: 'p2', name: '', oauth: false, apiKey: false, configured: true })
    expect(card2.label).toBe('p2')
  })
})