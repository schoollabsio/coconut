/**
 * Pure form helpers for the custom-provider editor (issue #105): the form's
 * field state, its text/field parsing, client-side validation, and the small
 * derivation helpers the list row / selected-provider card render. Kept free
 * of backend/React deps so they are unit-testable; the backend round trips
 * live in custom-provider-actions.ts.
 */
import type { AuthProviderStatus, CustomProviderInfoResult } from '../../protocol'
import { readProviders, type CustomProviderDraft, type CustomProviderModel } from '../../yaml-patch'

/** The add/edit form's draft state (plain strings; validated on submit). */
export interface ProviderFormFields {
  id: string
  name: string
  baseUrl: string
  api: string
  apiKey: string
  headersText: string
  modelsText: string
}

export const emptyForm: ProviderFormFields = {
  id: '',
  name: '',
  baseUrl: '',
  api: '',
  apiKey: '',
  headersText: '',
  modelsText: '',
}

/** "Key: value" lines → a headers map; blank lines and # comments skipped. */
export function parseHeadersText(text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const i = trimmed.indexOf(':')
    if (i < 1) throw new Error(`header line must be "Key: value" — got ${JSON.stringify(trimmed)}`)
    out[trimmed.slice(0, i).trim()] = trimmed.slice(i + 1).trim()
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function formatHeadersText(headers?: Record<string, string>): string {
  return Object.entries(headers ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n')
}

/** One model id per line → ids (blank lines skipped, duplicates dropped). */
export function parseModelIdsText(text: string): string[] {
  const out: string[] = []
  for (const line of text.split('\n')) {
    const id = line.trim()
    if (id && !out.includes(id)) out.push(id)
  }
  return out
}

/**
 * Ids → model entries, preserving the pre-existing entry's `reasoning: true`
 * AND its preserved unmanaged fields (extraLines: contextWindow, name,
 * modelOverrides, …) when the id survives the edit. Fresh entries are bare
 * `{ id, reasoning: false }` (issue #105 decision 6), which satisfies the
 * ≥1-models validation and keeps thinking limited to off.
 */
export function mergeModels(ids: string[], previous: CustomProviderModel[]): CustomProviderModel[] {
  const out: CustomProviderModel[] = []
  for (const id of ids) {
    const prev = previous.find((m) => m.id === id)
    if (out.some((m) => m.id === id)) continue
    out.push({ id, reasoning: prev?.reasoning ?? false, extraLines: prev?.extraLines })
  }
  return out
}

/** Form fields → a draft entry. `previous` supplies the extraLines passthrough
 *  (advanced keys the form does not manage) for edits. */
export function draftFromForm(
  fields: ProviderFormFields,
  models: CustomProviderModel[],
  previous?: CustomProviderDraft,
): CustomProviderDraft {
  const draft: CustomProviderDraft = {
    id: fields.id.trim(),
    models,
    extraLines: previous?.extraLines,
  }
  const name = fields.name.trim()
  if (name) draft.name = name
  draft.baseUrl = fields.baseUrl.trim()
  draft.api = fields.api.trim()
  const key = fields.apiKey.trim()
  if (key) draft.apiKey = key
  const headers = parseHeadersText(fields.headersText)
  if (headers) draft.headers = headers
  return draft
}

/**
 * Client-side form validation; resolves to the message to show, or null when
 * the form is submittable. Mirrors settings.yaml's server-side rules (custom
 * ids are not built-in provider ids; baseUrl is http/https; api is a known
 * pi format) so failures surface before a round trip.
 */
export function validateForm(
  fields: ProviderFormFields,
  apis: string[],
  builtinProviders: string[],
  existingIds: string[],
  editingId: string | null,
): string | null {
  const id = fields.id.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    return 'provider id: use letters, digits, dot, dash or underscore (starting with a letter or digit)'
  }
  if (builtinProviders.includes(id)) {
    return `"${id}" is a built-in provider id — override its endpoint in Settings → Advanced instead`
  }
  if (editingId === null && existingIds.includes(id)) {
    return `a provider named "${id}" already exists`
  }
  if (!/^https?:\/\/\S+$/i.test(fields.baseUrl.trim())) {
    return 'baseUrl must be an http(s) URL'
  }
  if (!apis.includes(fields.api.trim())) {
    return 'pick an API format'
  }
  return null
}

/** readProviders that never throws — an unparseable providers: line reads as
 *  "no custom providers" (the Custom providers section surfaces the error). */
export function readProvidersSafe(yaml: string): CustomProviderDraft[] {
  try {
    return readProviders(yaml)
  } catch {
    return []
  }
}

/** Whether `id` names a custom provider: present in the live YAML's
 *  providers: block and not one of pi's built-in ids (a built-in id under
 *  providers: is an endpoint override with built-in auth semantics). */
export function isCustomProvider(info: CustomProviderInfoResult | null, yaml: string, id: string): boolean {
  if (!info || !id || info.builtinProviders.includes(id)) return false
  return readProvidersSafe(yaml).some((p) => p.id === id)
}

/** The list row's identity strings (pure, kept out of the component). */
export function customProviderRowText(
  entry: CustomProviderDraft,
  discoverable: boolean,
): { title: string; summary: string; warn: string | null } {
  const count = entry.models.length
  return {
    title: entry.name || entry.id,
    summary: `${entry.baseUrl ?? '—'} · ${entry.api ?? '—'} · ${count} model${count === 1 ? '' : 's'}`,
    warn:
      count === 0
        ? `no models yet — run discovery${discoverable ? '' : ' or add models in Settings → Advanced'} before using it`
        : null,
  }
}

/** The selected provider's card strings (pure, kept out of the component). */
export function customProviderCardText(
  entry: CustomProviderDraft | undefined,
  selected: AuthProviderStatus,
): { label: string; summary: string } {
  const count = entry?.models.length ?? 0
  return {
    label: selected.name && selected.name !== selected.id ? selected.name : selected.id,
    summary: `${entry?.baseUrl ?? '—'} · ${entry?.api ?? '—'} · ${count} model${count === 1 ? '' : 's'}`,
  }
}