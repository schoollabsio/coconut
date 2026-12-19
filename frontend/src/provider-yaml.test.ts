import { describe, expect, it } from 'vitest'
import {
  isValidProviderId,
  readProviders,
  removeProvider,
  serializeProviderEntry,
  upsertProvider,
  yamlScalar,
  type CustomProviderDraft,
} from './yaml-patch'

/** A slice of the shipped template: the providers block is commented out. */
const DefaultSettingsYAMLTemplate = [
  '# coconut settings',
  'provider: anthropic',
  '# providers:',
  '#   openrouter:',
  '#     baseUrl: https://openrouter.ai/api/v1',
  'bashWhitelist:',
  '  - ls',
].join('\n')

const entry: CustomProviderDraft = {
  id: 'myproxy',
  name: 'My Proxy',
  baseUrl: 'https://proxy.example.com/v1',
  api: 'openai-completions',
  apiKey: 'sk-sec ret',
  authHeader: true,
  headers: { 'X-Tenant': 'blue' },
  models: [
    { id: 'model-a', reasoning: false },
    { id: 'model-b', reasoning: true },
  ],
}

describe('readProviders', () => {
  it('reads nothing from the shipped template (commented providers block)', () => {
    expect(readProviders(DefaultSettingsYAMLTemplate)).toEqual([])
  })

  it('parses entries, headers, models, quoted values and comments', () => {
    const yaml = [
      'provider: myproxy',
      'providers:',
      '  # a comment above the entry',
      '  myproxy:',
      '    name: "My Proxy" # inline comment',
      '    baseUrl: https://proxy.example.com/v1',
      '    api: openai-completions',
      '    apiKey: sk-sec ret',
      '    authHeader: true',
      '    headers:',
      '      X-Tenant: blue',
      '    models:',
      '      - id: model-a',
      '        reasoning: false',
      '      - id: model-b',
      '        reasoning: true',
      '  other:',
      '    baseUrl: https://other.example.com/v1',
      'bashWhitelist: [ls]',
    ].join('\n')
    const parsed = readProviders(yaml)
    expect(parsed).toHaveLength(2)
    expect(parsed[0]).toEqual({
      id: 'myproxy',
      name: 'My Proxy',
      baseUrl: 'https://proxy.example.com/v1',
      api: 'openai-completions',
      apiKey: 'sk-sec ret',
      authHeader: true,
      headers: { 'X-Tenant': 'blue' },
      models: [
        { id: 'model-a', reasoning: false },
        { id: 'model-b', reasoning: true },
      ],
    })
    expect(parsed[1].id).toBe('other')
    expect(parsed[1].models).toEqual([])
  })

  it('throws on a providers: line it cannot parse (flow style)', () => {
    expect(() => readProviders('provider: x\nproviders: { myproxy: {} }\n')).toThrow(/cannot parse/)
  })
})

describe('upsertProvider', () => {
  it('appends the providers block when the file has none', () => {
    const yaml = 'provider: anthropic\nbashWhitelist: [ls]\n'
    const next = upsertProvider(yaml, entry)
    expect(next).toContain('providers:\n  myproxy:')
    // The appended block round-trips through the reader.
    const parsed = readProviders(next)
    expect(parsed[0].id).toBe('myproxy')
    expect(parsed[0].apiKey).toBe('sk-sec ret')
    expect(parsed[0].models).toEqual(entry.models)
  })

  it('adds an entry to a live block without touching other entries or comments', () => {
    const yaml = [
      'provider: other',
      '# documentation comment',
      'providers:',
      '  other:',
      '    baseUrl: https://other.example.com/v1',
      '    api: openai-completions',
      '    models:',
      '      - id: m',
      '        reasoning: false',
      '# trailing comment',
      'bashWhitelist: [ls]',
    ].join('\n')
    const next = upsertProvider(yaml, entry)
    expect(next).toContain('# documentation comment')
    expect(next).toContain('# trailing comment')
    expect(next).toContain('  other:')
    const parsed = readProviders(next)
    expect(parsed.map((p) => p.id)).toEqual(['other', 'myproxy'])
    expect(parsed[0].models).toEqual([{ id: 'm', reasoning: false }])
  })

  it('rewrites an existing entry in place', () => {
    const first = upsertProvider('provider: x\n', entry)
    const edited: CustomProviderDraft = { ...entry, apiKey: 'sk-rotated', models: [{ id: 'model-c', reasoning: false }] }
    const next = upsertProvider(first, edited)
    expect(next).not.toContain('sk-sec ret')
    const parsed = readProviders(next)
    expect(parsed).toHaveLength(1)
    expect(parsed[0].apiKey).toBe('sk-rotated')
    expect(parsed[0].models).toEqual([{ id: 'model-c', reasoning: false }])
  })

  it('preserves unmanaged (advanced) keys through an edit', () => {
    const withExtra: CustomProviderDraft = {
      ...entry,
      extraLines: ['    compat:', '      supportsTools: false'],
    }
    const yaml = upsertProvider('provider: x\n', withExtra)
    expect(yaml).toContain('    compat:')
    expect(yaml).toContain('      supportsTools: false')
    const parsed = readProviders(yaml)
    expect(parsed[0].models).toEqual(entry.models)
  })

  it('rejects invalid ids', () => {
    expect(() => upsertProvider('provider: x\n', { ...entry, id: 'Bad Id' })).toThrow(/invalid provider id/)
    expect(isValidProviderId('my.proxy-1_x')).toBe(true)
    expect(isValidProviderId('-nope')).toBe(false)
  })
})

describe('removeProvider', () => {
  it('removes one entry and keeps the rest', () => {
    let yaml = upsertProvider('provider: x\n', entry)
    yaml = upsertProvider(yaml, { id: 'second', models: [] })
    const next = removeProvider(yaml, 'myproxy')
    expect(next).not.toContain('myproxy')
    expect(readProviders(next).map((p) => p.id)).toEqual(['second'])
  })

  it('removes the whole block when the last entry goes', () => {
    const yaml = upsertProvider('provider: x\n', entry)
    const next = removeProvider(yaml, 'myproxy')
    expect(next).not.toContain('providers:')
    expect(readProviders(next)).toEqual([])
  })

  it('is a no-op for unknown ids', () => {
    const yaml = 'provider: x\n'
    expect(removeProvider(yaml, 'ghost')).toBe(yaml)
  })
})

describe('yamlScalar', () => {
  it('quotes only when needed', () => {
    expect(yamlScalar('https://api.example.com/v1')).toBe('https://api.example.com/v1')
    expect(yamlScalar('sk-abc123')).toBe('sk-abc123')
    expect(yamlScalar('has space')).toBe('"has space"')
    expect(yamlScalar('a: b')).toBe('"a: b"')
    expect(yamlScalar('')).toBe('""')
  })
})

describe('serializeProviderEntry', () => {
  it('emits bare {id, reasoning} model entries (issue #105 decision 6)', () => {
    const lines = serializeProviderEntry({ id: 'p', models: [{ id: 'm' }] })
    expect(lines).toContain('      - id: m')
    expect(lines).toContain('        reasoning: false')
  })
})