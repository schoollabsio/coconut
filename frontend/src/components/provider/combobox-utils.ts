/**
 * Pure combobox logic for the composer's provider/model picker: group the
 * signed-in providers (with their cached models), filter across provider
 * names + model names/ids, and flatten to selectable rows for keyboard
 * navigation. Kept out of the component so ProviderModelCombobox stays a thin
 * render (same split as chip-utils.ts).
 */
import type { AuthModel, AuthProviderStatus } from '../../protocol'
import { providerName } from './pieces'

/** One provider and its (cached, filtered) models — a combobox section. */
export interface ComboboxGroup {
  provider: AuthProviderStatus
  label: string
  models: AuthModel[]
}

/** A flat list row: 'group' rows are non-selectable headers, 'model' rows
 *  are the pickable entries. `id` doubles as the aria-activedescendant value. */
export interface ComboboxRow {
  kind: 'group' | 'model'
  id: string
  providerId: string
  label: string
  /** Raw model id as a secondary line, when it differs from the label. */
  sub?: string
  /** Model rows only. */
  model?: AuthModel
  /** The live selection: active provider + current model. */
  selected: boolean
}

/**
 * Signed-in providers with their cached models, as combobox groups. Sorted by
 * provider name. A non-empty query keeps a provider whole when its own name
 * or id matches; otherwise only its models whose name/id match are kept
 * (providers with no match drop out). Empty query keeps everything.
 */
export function comboboxGroups(
  providers: AuthProviderStatus[],
  modelsByProvider: Record<string, AuthModel[]>,
  query: string,
): ComboboxGroup[] {
  const signedIn = providers
    .filter((p) => p.configured)
    .sort((a, b) => providerName(a).localeCompare(providerName(b)))
    .map((p) => ({ provider: p, label: providerName(p), models: modelsByProvider[p.id] ?? [] }))
  const q = query.trim().toLowerCase()
  if (!q) return signedIn
  return signedIn
    .map((g) => {
      if (g.label.toLowerCase().includes(q) || g.provider.id.toLowerCase().includes(q)) return g
      const models = g.models.filter(
        (m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
      )
      return models.length > 0 ? { ...g, models } : null
    })
    .filter((g): g is ComboboxGroup => g !== null)
}

/** Flatten groups to rows: a group header, then one row per model. A model
 *  row is `selected` when it belongs to the active provider and resolves to
 *  the current model id. */
export function comboboxRows(
  groups: ComboboxGroup[],
  activeProviderId: string,
  currentModelId: string,
): ComboboxRow[] {
  const rows: ComboboxRow[] = []
  for (const g of groups) {
    rows.push({
      kind: 'group',
      id: `cb-group-${g.provider.id}`,
      providerId: g.provider.id,
      label: g.label,
      selected: false,
    })
    for (const m of g.models) {
      const friendly = m.name && m.name !== m.id
      rows.push({
        kind: 'model',
        id: `cb-model-${g.provider.id}-${m.id}`,
        providerId: g.provider.id,
        label: friendly ? m.name : m.id,
        sub: friendly ? m.id : undefined,
        model: m,
        selected: g.provider.id === activeProviderId && currentModelId === m.id,
      })
    }
  }
  return rows
}

/** Pre-highlight: the live selection when it is visible, else the first
 *  model row, else -1 (nothing selectable). */
export function initialActiveIndex(rows: ComboboxRow[]): number {
  const selected = rows.findIndex((r) => r.selected)
  if (selected >= 0) return selected
  return rows.findIndex((r) => r.kind === 'model')
}

/** Arrow/Home/End navigation over model rows only (group headers are
 *  skipped). Clamps at the ends; -1 when there is nothing to select. */
export function moveActiveIndex(
  rows: ComboboxRow[],
  current: number,
  action: 'up' | 'down' | 'home' | 'end',
): number {
  const selectable: number[] = []
  rows.forEach((r, i) => {
    if (r.kind === 'model') selectable.push(i)
  })
  if (selectable.length === 0) return -1
  if (action === 'home') return selectable[0]
  if (action === 'end') return selectable[selectable.length - 1]
  const delta = action === 'down' ? 1 : -1
  const pos = selectable.indexOf(current)
  if (pos === -1) return delta > 0 ? selectable[0] : selectable[selectable.length - 1]
  const next = pos + delta
  if (next < 0 || next >= selectable.length) return current
  return selectable[next]
}
