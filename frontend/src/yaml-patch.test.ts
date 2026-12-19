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
})
