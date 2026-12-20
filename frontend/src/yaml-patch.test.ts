import { describe, expect, it } from 'vitest'
import { readProviderModel, removeProvider, upsertProvider, withProviderModel } from './yaml-patch'

// Mirrors the shipped DefaultSettingsYAML (internal/core/settings.go).
const TEMPLATE = `# coconut settings

provider: anthropic

# Model pattern (optional): bare id, provider/model, or provider/model:thinking.
# model: claude-sonnet-4-5

apiKey: ""

# providers:
#   openrouter:
#     baseUrl: https://openrouter.ai/api/v1
#     apiKey: sk-or-...
`

describe('withProviderModel', () => {
  it('replaces the live provider line', () => {
    const out = withProviderModel(TEMPLATE, 'github-copilot', null)
    expect(out).toMatch(/^provider: github-copilot$/m)
    expect(out).not.toMatch(/^model:/m) // no live model line…
    expect(out).toMatch(/^#\s*model:/m) // …the commented one stays put
  })

  it('uncomments the template model line when a model is chosen', () => {
    const out = withProviderModel(TEMPLATE, 'anthropic', 'claude-sonnet-4-5')
    expect(out).toMatch(/^model: claude-sonnet-4-5$/m)
    expect(out).not.toMatch(/^#\s*model:/m)
  })

  it('replaces an already-live model line', () => {
    const yaml = TEMPLATE.replace('# model: claude-sonnet-4-5', 'model: gpt-5')
    const out = withProviderModel(yaml, 'openai', 'gpt-5-mini')
    expect(out).toMatch(/^model: gpt-5-mini$/m)
  })

  it('never touches the indented providers: block or providers: keys', () => {
    const yaml = [
      'provider: anthropic',
      '',
      'providers:',
      '  openrouter:',
      '    baseUrl: https://openrouter.ai/api/v1',
      '    apiKey: sk-or-x',
      '',
    ].join('\n')
    const out = withProviderModel(yaml, 'openrouter', 'anthropic/claude-sonnet-4')
    expect(out).toMatch(/^provider: openrouter$/m)
    expect(out).toContain('    apiKey: sk-or-x') // untouched
    expect(out).toMatch(/^model: anthropic\/claude-sonnet-4$/m)
  })

  it('adds provider/model lines when missing entirely', () => {
    const out = withProviderModel('# just comments\n', 'groq', 'llama-3')
    expect(out).toMatch(/^provider: groq$/m)
    expect(out).toMatch(/^model: llama-3$/m)
  })

  it('comments out a live model line when no model is chosen', () => {
    const yaml = TEMPLATE.replace('# model: claude-sonnet-4-5', 'model: gpt-5')
    const out = withProviderModel(yaml, 'anthropic', null)
    expect(out).not.toMatch(/^model:/m)
    expect(out).toMatch(/^# model: gpt-5$/m)
  })

  it('revives the commented model line when a model is chosen again', () => {
    const yaml = TEMPLATE.replace('# model: claude-sonnet-4-5', 'model: gpt-5')
    const cleared = withProviderModel(yaml, 'anthropic', null)
    const out = withProviderModel(cleared, 'anthropic', 'claude-opus-4')
    expect(out).toMatch(/^model: claude-opus-4$/m)
    expect(out.match(/^#?\s*model:/gm)).toHaveLength(1)
  })
})

describe('readProviderModel', () => {
  it('reads live provider/model lines', () => {
    const yaml = TEMPLATE.replace('# model: claude-sonnet-4-5', 'model: claude-sonnet-4-5')
    expect(readProviderModel(yaml)).toEqual({ provider: 'anthropic', model: 'claude-sonnet-4-5' })
  })

  it('ignores commented lines and blank values', () => {
    expect(readProviderModel(TEMPLATE)).toEqual({ provider: 'anthropic', model: null })
    expect(readProviderModel('# provider: x\nprovider:\n')).toEqual({ provider: null, model: null })
  })

  it('ignores indented providers: entries', () => {
    const yaml = 'providers:\n  openrouter:\n    model: nope\n'
    expect(readProviderModel(yaml)).toEqual({ provider: null, model: null })
  })
})

describe('upsertProvider / removeProvider', () => {
  const entry = {
    id: 'myproxy',
    baseUrl: 'https://proxy.example.com/v1',
    api: 'openai-completions',
    apiKey: 'sk-x',
    headers: { 'X-Tenant': 'blue' },
    models: [{ id: 'm1' }, { id: 'm2', reasoning: true }],
  }

  it('appends a providers: block when none is live (template default)', () => {
    const out = upsertProvider(TEMPLATE, entry)
    expect(out).toMatch(/^providers:$/m)
    expect(out).toMatch(/^ {2}myproxy:$/m)
    expect(out).toContain('    baseUrl: https://proxy.example.com/v1')
    expect(out).toContain('    api: openai-completions')
    expect(out).toContain('    apiKey: sk-x')
    expect(out).toContain('      X-Tenant: blue')
    expect(out).toContain('      - id: m1')
    expect(out).toContain('        reasoning: true')
    // The commented template block and other keys survive.
    expect(out).toMatch(/^provider: anthropic$/m)
  })

  it('replaces an existing entry without touching siblings or comments', () => {
    const yaml = [
      'provider: myproxy',
      '# custom endpoints below',
      'providers:',
      '  other:',
      '    baseUrl: https://other.example.com',
      '    api: openai-completions',
      '  myproxy:',
      '    baseUrl: https://old.example.com',
      '    api: openai-completions',
      '    models:',
      '      - id: stale',
      '',
      'bashWhitelist: [ls]',
      '',
    ].join('\n')
    const out = upsertProvider(yaml, { ...entry, models: [{ id: 'fresh' }] })
    expect(out).toContain('# custom endpoints below')
    expect(out).toContain('  other:')
    expect(out).toContain('    baseUrl: https://other.example.com')
    expect(out).not.toContain('stale')
    expect(out).not.toContain('old.example.com')
    expect(out).toContain('      - id: fresh')
    expect(out).toMatch(/^bashWhitelist: \[ls\]$/m)
  })

  it('inserts a new entry into an existing block', () => {
    const yaml = 'providers:\n  other:\n    baseUrl: https://o.test\n    api: openai-completions\n'
    const out = upsertProvider(yaml, { id: 'mine', baseUrl: 'https://m.test', api: 'anthropic-messages' })
    expect(out.indexOf('  other:')).toBeLessThan(out.indexOf('  mine:'))
    expect(out).toContain('    api: anthropic-messages')
  })

  it('quotes scalars that are not safely bare', () => {
    const out = upsertProvider('providers:\n', {
      id: 'p',
      baseUrl: 'https://x.test:8080/v1#frag',
      api: 'openai-completions',
      apiKey: 'sk: x',
    })
    expect(out).toContain('    baseUrl: "https://x.test:8080/v1#frag"')
    expect(out).toContain('    apiKey: "sk: x"')
  })

  it('removeProvider drops the entry and keeps the rest', () => {
    const yaml = [
      'providers:',
      '  other:',
      '    baseUrl: https://o.test',
      '  mine:',
      '    baseUrl: https://m.test',
      '    api: openai-completions',
      'bashWhitelist: [ls]',
    ].join('\n')
    const out = removeProvider(yaml, 'mine')
    expect(out).not.toMatch(/^ {2}mine:/m)
    expect(out).toContain('  other:')
    expect(out).toMatch(/^bashWhitelist: \[ls\]$/m)
  })

  it('removeProvider drops the providers: header when the block empties', () => {
    const yaml = 'provider: mine\nproviders:\n  mine:\n    baseUrl: https://m.test\n'
    const out = removeProvider(yaml, 'mine')
    expect(out).not.toMatch(/^providers:/m)
    expect(out).toMatch(/^provider: mine$/m)
  })

  it('removeProvider is a no-op for unknown entries', () => {
    const yaml = 'providers:\n  other:\n    baseUrl: https://o.test\n'
    expect(removeProvider(yaml, 'ghost')).toBe(yaml)
    expect(removeProvider('provider: x\n', 'ghost')).toBe('provider: x\n')
  })

  it('round-trips through the backend parser shape (indentation stable)', () => {
    const once = upsertProvider('provider: x\n', entry)
    const twice = upsertProvider(once, entry)
    expect(twice).toBe(once) // idempotent replace
  })

  it('quotes model ids that YAML would resolve as numbers', () => {
    // Regression: `- id: 123` re-parses as an int (yaml.v3) and the backend
    // rejects the save with "missing model id".
    const out = upsertProvider('providers:\n', {
      id: 'p',
      baseUrl: 'https://x.test/v1',
      api: 'openai-completions',
      models: [{ id: '123' }, { id: '1.5' }, { id: '007' }, { id: 'gpt-4' }],
    })
    expect(out).toContain('      - id: "123"')
    expect(out).toContain('      - id: "1.5"')
    expect(out).toContain('      - id: "007"')
    expect(out).toContain('      - id: gpt-4') // still bare
  })

  it('upsert absorbs a stray comment inside an entry (no duplicate keys)', () => {
    // Regression: the end-of-entry scan treated a 2-space comment as an
    // entry boundary, orphaning the entry tail and duplicating `api`.
    const yaml = [
      'providers:',
      '  myproxy:',
      '    baseUrl: https://x.test',
      '  # stray comment (YAML ignores comments, so this is inside the entry)',
      '    api: openai-completions',
    ].join('\n')
    const out = upsertProvider(yaml, { id: 'myproxy', baseUrl: 'https://y.test', api: 'openai-completions' })
    const apiCount = out.split('api:').length - 1
    expect(apiCount).toBe(1)
    expect(out).toContain('    baseUrl: https://y.test')
  })

  it('keeps a comment that precedes the next entry', () => {
    const yaml = [
      'providers:',
      '  a:',
      '    baseUrl: https://a.test',
      '  # note for b',
      '  b:',
      '    baseUrl: https://b.test',
    ].join('\n')
    const out = upsertProvider(yaml, { id: 'a', baseUrl: 'https://a2.test', api: 'openai-completions' })
    expect(out).toContain('  # note for b')
    expect(out).toContain('  b:')
  })

  it('replaces entries in a 4-space-indented block without duplicating keys', () => {
    // Regression: the scanner assumed exactly 2-space entry indentation.
    const yaml = [
      'providers:',
      '    other:',
      '        baseUrl: https://o.test',
      '    mine:',
      '        baseUrl: https://m.test',
      'bashWhitelist: [ls]',
    ].join('\n')
    const out = upsertProvider(yaml, { id: 'mine', baseUrl: 'https://m2.test', api: 'openai-completions' })
    expect(out.match(/^ {4}mine:/gm)).toHaveLength(1)
    expect(out).toContain('      baseUrl: https://m2.test') // entry indent + one level
    expect(out).toContain('      api: openai-completions')
    expect(out).toContain('    other:')
    expect(out.match(/^bashWhitelist/m)).toBeTruthy()
  })

  it('removeProvider works on a 4-space-indented block', () => {
    const yaml = [
      'providers:',
      '    other:',
      '        baseUrl: https://o.test',
      '    mine:',
      '        baseUrl: https://m.test',
    ].join('\n')
    const out = removeProvider(yaml, 'mine')
    expect(out).not.toMatch(/^ {4}mine:/m)
    expect(out).toContain('    other:')
  })

  it('carries authHeader, Extra keys and per-model extras through a display-name-only edit', () => {
    // Regression: the draft used to rewrite the entry from the fixed form
    // shape, silently dropping authHeader, provider-level Extra keys and
    // per-model name/contextWindow on any UI save.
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
    const out = upsertProvider(yaml, {
      id: 'myproxy',
      name: 'Renamed',
      baseUrl: 'https://x.test/v1',
      api: 'openai-completions',
      authHeader: false,
      extra: { contextWindow: 128000 },
      models: [
        { id: 'm1', reasoning: true, raw: { id: 'm1', name: 'Model One', contextWindow: 32000, reasoning: true } },
      ],
    })
    expect(out).toContain('    name: Renamed')
    expect(out).toContain('    authHeader: false')
    expect(out).toContain('    contextWindow: 128000')
    expect(out).toContain('        name: Model One')
    expect(out).toContain('        contextWindow: 32000')
    expect(out.match(/- id: m1/g)).toHaveLength(1)
    // reasoning comes from the explicit flag only — no duplicate key.
    expect(out.match(/reasoning: true/g)).toHaveLength(1)
  })

  it('serializes explicit authHeader and structured Extra values', () => {
    const out = upsertProvider('providers:\n', {
      id: 'p',
      baseUrl: 'https://x.test/v1',
      api: 'openai-completions',
      authHeader: true,
      extra: { modelOverrides: { a: 1 }, tags: ['x'], ratio: 1.5, flag: true, note: null },
    })
    expect(out).toContain('    authHeader: true')
    expect(out).toContain('    modelOverrides: {"a":1}') // JSON flow is valid YAML
    expect(out).toContain('    tags: ["x"]')
    expect(out).toContain('    ratio: 1.5')
    expect(out).toContain('    flag: true')
    expect(out).toContain('    note: null')
  })

  it('upsert with no passthrough fields emits none of them', () => {
    const out = upsertProvider('providers:\n', { id: 'p', baseUrl: 'https://x.test/v1', api: 'openai-completions' })
    expect(out).not.toContain('authHeader')
    expect(out).not.toMatch(/contextWindow|reasoning/)
  })
})
