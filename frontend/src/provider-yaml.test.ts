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

  it('keeps block comments when the last entry with comments goes', () => {
    const yaml = [
      'provider: x',
      'providers:',
      '  # why this endpoint exists',
      '  myproxy:',
      '    baseUrl: https://proxy.example.com/v1',
      '    api: openai-completions',
      '    models:',
      '      - id: model-a',
      '        reasoning: false',
      '  # kept for the next entry',
      'bashWhitelist: [ls]',
    ].join('\n')
    const next = removeProvider(yaml, 'myproxy')
    expect(next).not.toContain('myproxy')
    expect(next).toContain('# why this endpoint exists')
    expect(next).toContain('# kept for the next entry')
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

  it('quotes strings YAML would resolve to another type', () => {
    // A manual model id "123" must round-trip as a string — bare 123 is a
    // numeric YAML scalar the backend's string model-id check rejects.
    expect(yamlScalar('123')).toBe('"123"')
    expect(yamlScalar('true')).toBe('"true"')
    expect(yamlScalar('false')).toBe('"false"')
    expect(yamlScalar('null')).toBe('"null"')
    expect(yamlScalar('1.5')).toBe('"1.5"')
    expect(yamlScalar('-3')).toBe('"-3"')
    expect(yamlScalar('.inf')).toBe('".inf"')
    expect(yamlScalar('~')).toBe('"~"')
    // Strings that merely look numeric stay bare.
    expect(yamlScalar('123abc')).toBe('123abc')
    expect(yamlScalar('sk-123')).toBe('sk-123')
  })
})

describe('YAML scalar round trips (lossless reader/writer)', () => {
  it('decodes single-quoted scalars without the literal apostrophes', () => {
    const yaml = [
      'provider: myproxy',
      'providers:',
      '  myproxy:',
      "    apiKey: 'sk-secret'",
      "    baseUrl: https://proxy.example.com/v1",
      "    api: 'openai-completions'",
      'bashWhitelist: [ls]',
    ].join('\n')
    const parsed = readProviders(yaml)
    expect(parsed[0].apiKey).toBe('sk-secret')
    expect(parsed[0].api).toBe('openai-completions')
    // Re-serializing the parsed draft must not write literal apostrophes.
    const next = upsertProvider(yaml, parsed[0])
    expect(next).not.toContain("'sk-secret'")
    expect(readProviders(next)[0].apiKey).toBe('sk-secret')
    expect(readProviders(next)[0].api).toBe('openai-completions')
  })

  it('un-doubles single-quote escapes', () => {
    const yaml = "provider: x\nproviders:\n  myproxy:\n    apiKey: 'it''s fine'\n"
    expect(readProviders(yaml)[0].apiKey).toBe("it's fine")
  })

  it('round-trips numeric and reserved-string model ids as strings', () => {
    const numeric: CustomProviderDraft = { id: 'myproxy', models: [{ id: '123', reasoning: false }] }
    const yaml = upsertProvider('provider: x\n', numeric)
    expect(yaml).toContain('- id: "123"')
    const parsed = readProviders(yaml)
    expect(parsed[0].models[0].id).toBe('123')
    for (const reserved of ['true', 'null', 'yes', '1.5']) {
      const next = upsertProvider('provider: x\n', { id: 'myproxy', models: [{ id: reserved }] })
      expect(readProviders(next)[0].models[0].id).toBe(reserved)
    }
  })
})

describe('per-model field preservation', () => {
  it('keeps contextWindow and other model fields through read → edit → write', () => {
    const yaml = [
      'provider: myproxy',
      'providers:',
      '  myproxy:',
      '    baseUrl: https://proxy.example.com/v1',
      '    api: openai-completions',
      '    models:',
      '      - id: model-a',
      '        reasoning: true',
      '        contextWindow: 200000',
      '        name: Model A',
      '        modelOverrides:',
      '          temperature: 0.5',
      '      - id: model-b',
      '        reasoning: false',
      'bashWhitelist: [ls]',
    ].join('\n')
    const parsed = readProviders(yaml)
    expect(parsed[0].models[0].id).toBe('model-a')
    expect(parsed[0].models[0].reasoning).toBe(true)
    // The panel-managed id/reasoning are parsed out; the rest is preserved.
    expect(parsed[0].models[0].extraLines).toEqual([
      '        contextWindow: 200000',
      '        name: Model A',
      '        modelOverrides:',
      '          temperature: 0.5',
    ])
    // Edit an unrelated field (apiKey) — the model fields must survive.
    const edited: CustomProviderDraft = { ...parsed[0], apiKey: 'sk-rotated' }
    const next = upsertProvider(yaml, edited)
    expect(next).toContain('contextWindow: 200000')
    expect(next).toContain('name: Model A')
    expect(next).toContain('modelOverrides:')
    expect(next).toContain('temperature: 0.5')
    const reparsed = readProviders(next)
    expect(reparsed[0].apiKey).toBe('sk-rotated')
    expect(reparsed[0].models[0]).toMatchObject({ id: 'model-a', reasoning: true })
    expect(reparsed[0].models[0].extraLines).toContain('        contextWindow: 200000')
    expect(reparsed[0].models[1]).toEqual({ id: 'model-b', reasoning: false })
  })
})

describe('serializeProviderEntry', () => {
  it('emits bare {id, reasoning} model entries (issue #105 decision 6)', () => {
    const lines = serializeProviderEntry({ id: 'p', models: [{ id: 'm' }] })
    expect(lines).toContain('      - id: m')
    expect(lines).toContain('        reasoning: false')
  })
})