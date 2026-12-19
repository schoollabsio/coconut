import { describe, expect, it } from 'vitest'
import {
  comboboxGroups,
  comboboxRows,
  initialActiveIndex,
  moveActiveIndex,
  type ComboboxGroup,
  type ComboboxRow,
} from './combobox-utils'
import type { AuthModel, AuthProviderStatus } from '../../protocol'

const provider = (id: string, name: string, configured = true): AuthProviderStatus => ({
  id,
  name,
  oauth: true,
  apiKey: true,
  configured,
})

const model = (id: string, name: string, p: string): AuthModel => ({ id, name, provider: p })

const PROVIDERS = [provider('anthropic', 'Anthropic'), provider('openai', 'OpenAI'), provider('x', 'Signed out', false)]

const MODELS: Record<string, AuthModel[]> = {
  anthropic: [model('claude-x', 'Claude X', 'anthropic'), model('claude-y', 'claude-y', 'anthropic')],
  openai: [model('gpt-4o', 'GPT-4o', 'openai')],
}

describe('comboboxGroups', () => {
  it('lists signed-in providers sorted by name, dropping unconfigured ones', () => {
    const groups = comboboxGroups(PROVIDERS, MODELS, '')
    expect(groups.map((g) => g.provider.id)).toEqual(['anthropic', 'openai'])
    expect(groups[0].models).toHaveLength(2)
  })

  it('defaults a provider with no cache entry to an empty model list', () => {
    const groups = comboboxGroups([provider('xai', 'xAI')], {}, '')
    expect(groups).toHaveLength(1)
    expect(groups[0].models).toEqual([])
  })

  it('an empty/whitespace query keeps everything', () => {
    expect(comboboxGroups(PROVIDERS, MODELS, '   ')).toHaveLength(2)
  })

  it('a provider-name match keeps the whole group', () => {
    const groups = comboboxGroups(PROVIDERS, MODELS, 'open')
    expect(groups.map((g) => g.provider.id)).toEqual(['openai'])
    expect(groups[0].models).toHaveLength(1)
  })

  it('a provider-id match keeps the whole group', () => {
    const groups = comboboxGroups(PROVIDERS, MODELS, 'ANTHROP')
    expect(groups.map((g) => g.provider.id)).toEqual(['anthropic'])
  })

  it('a model-name or model-id match narrows within the group', () => {
    const groups = comboboxGroups(PROVIDERS, MODELS, 'claude')
    expect(groups).toHaveLength(1)
    expect(groups[0].models.map((m) => m.id)).toEqual(['claude-x', 'claude-y'])
  })

  it('matches on the raw id even when the friendly name differs', () => {
    const groups = comboboxGroups(PROVIDERS, MODELS, 'claude-y')
    expect(groups[0].models.map((m) => m.id)).toEqual(['claude-y'])
  })

  it('drops providers with no matching model', () => {
    expect(comboboxGroups(PROVIDERS, MODELS, 'gpt')).toHaveLength(1)
    expect(comboboxGroups(PROVIDERS, MODELS, 'zzz')).toHaveLength(0)
  })
})

describe('comboboxRows', () => {
  const groups: ComboboxGroup[] = comboboxGroups(PROVIDERS, MODELS, '')

  it("emits a non-selectable group header before each provider's models", () => {
    const rows = comboboxRows(groups, 'anthropic', 'claude-x')
    expect(rows.map((r) => r.kind)).toEqual(['group', 'model', 'model', 'group', 'model'])
    expect(rows.filter((r) => r.kind === 'group').every((r) => !r.selected)).toBe(true)
  })

  it('labels a model row by its friendly name with the raw id as sub', () => {
    const rows = comboboxRows(groups, '', '')
    const friendly = rows.find((r) => r.id === 'cb-model-anthropic-claude-x')
    expect(friendly).toMatchObject({ label: 'Claude X', sub: 'claude-x' })
    // A model whose name equals its id gets no redundant sub line.
    const bare = rows.find((r) => r.id === 'cb-model-anthropic-claude-y')
    expect(bare).toMatchObject({ label: 'claude-y', sub: undefined })
  })

  it("marks only the active provider's current model as selected", () => {
    const rows = comboboxRows(groups, 'anthropic', 'claude-x')
    const selected = rows.filter((r) => r.selected).map((r) => r.id)
    expect(selected).toEqual(['cb-model-anthropic-claude-x'])
    // The same model id under a DIFFERENT provider is not the selection.
    const other = comboboxRows(groups, 'openai', 'claude-x')
    expect(other.filter((r) => r.selected)).toHaveLength(0)
  })

  it('gives every model row a unique stable id', () => {
    const ids = comboboxRows(groups, '', '').map((r) => r.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('initialActiveIndex', () => {
  const rows = comboboxRows(comboboxGroups(PROVIDERS, MODELS, ''), 'anthropic', 'claude-x')

  it('pre-highlights the live selection', () => {
    expect(initialActiveIndex(rows)).toBe(1)
  })

  it('falls back to the first model row when nothing is selected', () => {
    const rows0 = comboboxRows(comboboxGroups(PROVIDERS, MODELS, ''), 'nobody', 'none')
    expect(initialActiveIndex(rows0)).toBe(1)
  })

  it('returns -1 when there is nothing selectable', () => {
    expect(initialActiveIndex([{ kind: 'group', id: 'g', providerId: 'p', label: 'P', selected: false }])).toBe(-1)
    expect(initialActiveIndex([])).toBe(-1)
  })
})

describe('moveActiveIndex', () => {
  const rows: ComboboxRow[] = [
    { kind: 'group', id: 'g1', providerId: 'a', label: 'A', selected: false },
    { kind: 'model', id: 'm1', providerId: 'a', label: 'M1', selected: false },
    { kind: 'model', id: 'm2', providerId: 'a', label: 'M2', selected: false },
    { kind: 'group', id: 'g2', providerId: 'b', label: 'B', selected: false },
    { kind: 'model', id: 'm3', providerId: 'b', label: 'M3', selected: false },
  ]

  it('steps down and up, skipping group headers', () => {
    expect(moveActiveIndex(rows, 0, 'down')).toBe(1)
    expect(moveActiveIndex(rows, 1, 'down')).toBe(2)
    expect(moveActiveIndex(rows, 2, 'down')).toBe(4) // skips the g2 header
    expect(moveActiveIndex(rows, 4, 'up')).toBe(2)
    expect(moveActiveIndex(rows, 2, 'up')).toBe(1)
  })

  it('clamps at the ends', () => {
    expect(moveActiveIndex(rows, 1, 'up')).toBe(1)
    expect(moveActiveIndex(rows, 4, 'down')).toBe(4)
  })

  it('Home/End jump to the first/last model row', () => {
    expect(moveActiveIndex(rows, 4, 'home')).toBe(1)
    expect(moveActiveIndex(rows, 1, 'end')).toBe(4)
  })

  it('recovers when the current index is not a model row', () => {
    expect(moveActiveIndex(rows, 0, 'down')).toBe(1)
    // A group-header index is not a navigation anchor: down starts at the
    // first model, up lands on the last.
    expect(moveActiveIndex(rows, 3, 'down')).toBe(1)
    expect(moveActiveIndex(rows, 3, 'up')).toBe(4)
  })

  it('returns -1 when there is nothing selectable', () => {
    expect(moveActiveIndex([], 0, 'down')).toBe(-1)
    expect(moveActiveIndex([{ kind: 'group', id: 'g', providerId: 'p', label: 'P', selected: false }], -1, 'end')).toBe(-1)
  })
})
