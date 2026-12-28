import { BackendClient } from '../../backend'
import {
  Cmd,
  type AuthModel,
  type CustomProviderDiscoverPayload,
  type CustomProviderDiscoverResult,
  type CustomProviderInfo,
  type CustomProviderListResult,
  type CustomProviderModelInput,
  type CustomProviderSavePayload,
} from '../../protocol'
import { isTrustedHttpUrl } from '../../url-validation'

export const DISCOVERABLE_APIS = new Set(['openai-completions', 'openai-responses'])

export interface DraftForm {
  editingId: string | null
  id: string
  name: string
  baseUrl: string
  api: string
  apiKey: string
  headersText: string
  models: CustomProviderModelInput[]
  authHeader?: boolean
  hasApiKey: boolean
  clearApiKey: boolean
}

export const EMPTY_FORM: DraftForm = {
  editingId: null,
  id: '',
  name: '',
  baseUrl: '',
  api: 'openai-completions',
  apiKey: '',
  headersText: '',
  models: [],
  hasApiKey: false,
  clearApiKey: false,
}

export function formFromProvider(p: CustomProviderInfo): DraftForm {
  return {
    editingId: p.id,
    id: p.id,
    name: p.name ?? '',
    baseUrl: p.baseUrl ?? '',
    api: p.api ?? 'openai-completions',
    apiKey: '',
    headersText: headersToText(p.headers),
    models: toProviderModels(p.models ?? []),
    authHeader: p.authHeader,
    hasApiKey: p.hasApiKey,
    clearApiKey: false,
  }
}

/** Shared props for the two provider-row components: a single source of truth
 *  so the row view and its action buttons can never disagree on shapes. */
export interface ProviderRowProps {
  provider: CustomProviderInfo
  busy: boolean
  discovering: boolean
  onEdit: () => void
  onRemove: () => void
  onRefreshModels: () => void
}

export const BUTTON_CLASS =
  'rounded-lg border border-line px-2 py-1 text-xs text-mute hover:text-ink hover:bg-surface2 transition-colors disabled:opacity-50'

export const DANGER_BUTTON_CLASS =
  'rounded-lg border border-line px-2 py-1 text-xs text-danger hover:bg-surface2 transition-colors disabled:opacity-50'

/** Single place applying the `reasoning: true` default to a model record. */
export function toProviderModel(m: AuthModel | CustomProviderModelInput): CustomProviderModelInput {
  return { id: m.id, name: m.name, contextWindow: m.contextWindow, reasoning: m.reasoning ?? true }
}

export function toProviderModels(models: (AuthModel | CustomProviderModelInput)[]): CustomProviderModelInput[] {
  return models.map(toProviderModel)
}

/** Single source of the discovery-failure notification text. */
export function discoveryFailureMessage(message: string): string {
  return `model discovery failed: ${message}`
}

/** Normalized discover request for an already-listed provider (edit flows
 *  build theirs from the open DraftForm via discoverPayload instead). */
export function providerDiscoverPayload(p: CustomProviderInfo): CustomProviderDiscoverPayload {
  const headers = parseHeaders(headersToText(p.headers)) as Record<string, string>
  return {
    baseUrl: p.baseUrl ?? '',
    api: p.api ?? '',
    providerId: p.id,
    authHeader: p.authHeader,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
  }
}

/** Save request for re-saving an already-listed provider (e.g. after model
 *  discovery) without re-sending its saved token. */
export function providerSavePayload(
  p: CustomProviderInfo,
  models: (AuthModel | CustomProviderModelInput)[],
): CustomProviderSavePayload {
  return {
    id: p.id,
    originalId: p.id,
    name: p.name,
    baseUrl: p.baseUrl ?? '',
    api: p.api ?? '',
    headers: p.headers,
    models: toProviderModels(models),
  }
}

export function parseHeaders(text: string): Record<string, string> | string {
  const out: Record<string, string> = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const i = line.indexOf(':')
    if (i <= 0) return `header "${line}" is not "Key: value"`
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return out
}

export function headersToText(headers: Record<string, string> | undefined): string {
  return Object.entries(headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n')
}

export function validateForm(form: DraftForm, builtinIds: string[]): string | null {
  const id = form.id.trim()
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(id)) {
    return 'provider id must be letters, digits, dot, dash or underscore'
  }
  if (builtinIds.includes(id)) return `"${id}" is a built-in provider id — custom ids must not shadow it`
  if (!isTrustedHttpUrl(form.baseUrl)) return 'base URL must be a valid http(s) URL'
  const headers = parseHeaders(form.headersText)
  if (typeof headers === 'string') return headers
  const blankModel = form.models.findIndex((model) => model.id.trim() === '')
  if (blankModel >= 0) return `model ${blankModel + 1} needs an id`
  return null
}

export function buildSavePayload(
  form: DraftForm,
  headers: Record<string, string>,
  models: CustomProviderModelInput[],
): CustomProviderSavePayload {
  return {
    id: form.id.trim(),
    originalId: form.editingId ?? undefined,
    name: form.name.trim() || undefined,
    baseUrl: form.baseUrl.trim(),
    api: form.api,
    authHeader: form.authHeader,
    apiKey: form.apiKey.trim() || undefined,
    clearApiKey: form.clearApiKey || undefined,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    models: toProviderModels(models),
  }
}

export function discoverPayload(form: DraftForm, headers: Record<string, string>): CustomProviderDiscoverPayload {
  return {
    baseUrl: form.baseUrl.trim(),
    api: form.api,
    apiKey: form.apiKey.trim() || undefined,
    providerId: form.editingId ?? undefined,
    authHeader: form.authHeader,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
  }
}

export function editedProvider(
  meta: CustomProviderListResult | null | undefined,
  editingId: string | null,
): CustomProviderInfo | undefined {
  return editingId === null ? undefined : (meta?.providers ?? []).find((p) => p.id === editingId)
}

export function shouldDiscover(form: DraftForm, original: CustomProviderInfo | undefined): boolean {
  if (!DISCOVERABLE_APIS.has(form.api)) return false
  if (original === undefined) return true
  return (original.baseUrl || '') !== form.baseUrl.trim() || original.api !== form.api
}

export type DiscoverOutcome = { ok: true; models: AuthModel[] } | { ok: false; message: string }

export async function discover(client: BackendClient, payload: CustomProviderDiscoverPayload): Promise<DiscoverOutcome> {
  try {
    const resp = await client.command<CustomProviderDiscoverResult>(Cmd.CustomProviderDiscover, payload)
    if (!resp.ok) return { ok: false, message: resp.error?.message ?? 'discovery failed' }
    return { ok: true, models: resp.payload?.models ?? [] }
  } catch (err) {
    return { ok: false, message: String(err) }
  }
}

export async function saveProvider(client: BackendClient, payload: CustomProviderSavePayload): Promise<string | null> {
  try {
    const resp = await client.command(Cmd.CustomProviderSave, payload)
    return resp.ok ? null : resp.error?.message ?? 'provider save failed'
  } catch (err) {
    return String(err)
  }
}

export async function removeProvider(client: BackendClient, id: string): Promise<string | null> {
  try {
    const resp = await client.command(Cmd.CustomProviderRemove, { id })
    return resp.ok ? null : resp.error?.message ?? 'provider remove failed'
  } catch (err) {
    return String(err)
  }
}
