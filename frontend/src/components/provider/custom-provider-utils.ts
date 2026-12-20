/**
 * Pure logic behind the custom-providers section (issue #105): validation,
 * header parsing, draft building, and the settings round trips. Kept free of
 * React so it's unit-testable; the component is wiring only.
 */
import { BackendClient } from '../../backend'
import {
  Cmd,
  type AuthModel,
  type CustomProviderDiscoverPayload,
  type CustomProviderDiscoverResult,
  type CustomProviderInfo,
  type CustomProviderListResult,
  type SettingsValidateResult,
} from '../../protocol'
import { store } from '../../store'
import { isTrustedHttpUrl } from '../../url-validation'
import { upsertProvider, type CustomProviderDraft } from '../../yaml-patch'

/** API formats the backend auto-discovers (mirrors internal/core/discovery.go). */
export const DISCOVERABLE_APIS = new Set(['openai-completions', 'openai-responses'])

/** The add/edit form's state. `authHeader`/`extra` carry entry fields the
 *  form does not surface, untouched, so saves round-trip the whole entry. */
export interface DraftForm {
  /** null = adding a new provider; otherwise the id being edited. */
  editingId: string | null
  id: string
  name: string
  baseUrl: string
  api: string
  apiKey: string
  /** Raw header lines, one `Key: value` per line. */
  headersText: string
  /** `raw` is the model entry's original map — arbitrary per-model keys
   *  (name, contextWindow, …) travel with the draft back to the YAML. */
  models: { id: string; reasoning?: boolean; raw?: Record<string, unknown> }[]
  authHeader?: boolean
  extra?: Record<string, unknown>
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
}

/** Pre-fill the form from an existing provider. Model rows prefer the raw
 *  maps when present (per-model keys survive the edit round trip). */
export function formFromProvider(p: CustomProviderInfo): DraftForm {
  return {
    editingId: p.id,
    id: p.id,
    name: p.name ?? '',
    baseUrl: p.baseUrl ?? '',
    api: p.api ?? 'openai-completions',
    apiKey: p.apiKey ?? '',
    headersText: Object.entries(p.headers ?? {})
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n'),
    models: formModels(p),
    authHeader: p.authHeader,
    extra: p.extra,
  }
}

function formModels(p: CustomProviderInfo): DraftForm['models'] {
  if (p.rawModels && p.rawModels.length > 0) {
    return p.rawModels.map((raw) => ({
      id: typeof raw.id === 'string' ? raw.id : '',
      reasoning: raw.reasoning === true,
      raw,
    }))
  }
  return (p.models ?? []).map((m) => ({ id: m.id, reasoning: m.reasoning }))
}

/** Parse the headers textarea into a map; a string result is the error. */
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

/** Client-side pre-checks; returns the message to show, or null when OK. */
export function validateForm(form: DraftForm, builtinIds: string[]): string | null {
  const id = form.id.trim()
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(id)) {
    return 'provider id must be letters, digits, dot, dash or underscore'
  }
  // Built-in id shadowing is deliberately enforced HERE only: overriding a
  // built-in's endpoint via a providers: entry is documented built-in
  // behavior (the shipped settings template ships an `anthropic:` override
  // example for corporate proxies), so a backend validation error would
  // break hand-edited overrides. The UI flow just must not create them.
  if (builtinIds.includes(id)) {
    return `"${id}" is a built-in provider id — custom ids must not shadow it`
  }
  if (!isTrustedHttpUrl(form.baseUrl)) {
    return 'base URL must be a valid http(s) URL'
  }
  const headers = parseHeaders(form.headersText)
  if (typeof headers === 'string') return headers
  return null
}

/** Build the YAML draft from a validated form (headers already parsed).
 *  authHeader/extra ride along untouched; model entries keep their raw maps. */
export function buildDraft(form: DraftForm, headers: Record<string, string>, models: DraftForm['models']): CustomProviderDraft {
  return {
    id: form.id.trim(),
    name: form.name.trim() || undefined,
    baseUrl: form.baseUrl.trim(),
    api: form.api,
    apiKey: form.apiKey.trim() || undefined,
    authHeader: form.authHeader,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    extra: form.extra,
    models,
  }
}

/** The draft for an existing provider with freshly discovered models.
 *  Models are replaced wholesale (product decision); the entry's non-model
 *  fields (authHeader, Extra) still round-trip. */
export function draftWithModels(p: CustomProviderInfo, models: DraftForm['models']): CustomProviderDraft {
  return {
    id: p.id,
    name: p.name || undefined,
    baseUrl: p.baseUrl ?? '',
    api: p.api ?? '',
    apiKey: p.apiKey || undefined,
    authHeader: p.authHeader,
    headers: headersOrUndefined(p.headers),
    extra: p.extra,
    models,
  }
}

function headersOrUndefined(h: Record<string, string> | undefined): Record<string, string> | undefined {
  return h && Object.keys(h).length > 0 ? h : undefined
}

export function discoverPayload(form: DraftForm, headers: Record<string, string>): CustomProviderDiscoverPayload {
  return {
    baseUrl: form.baseUrl.trim(),
    api: form.api,
    apiKey: form.apiKey.trim() || undefined,
    authHeader: form.authHeader,
    headers: headersOrUndefined(headers),
  }
}

/** The provider being edited, if it is still in the listed set. */
export function editedProvider(
  meta: CustomProviderListResult | null | undefined,
  editingId: string | null,
): CustomProviderInfo | undefined {
  return editingId === null ? undefined : (meta?.providers ?? []).find((p) => p.id === editingId)
}

/** Auto-discovery runs on add, or when the endpoint/API actually changed on
 *  edit — otherwise the hand-added models and their reasoning flags persist
 *  as-is instead of being replaced wholesale. Only the two OpenAI-compatible
 *  formats are discoverable. */
export function shouldDiscover(form: DraftForm, original: CustomProviderInfo | undefined): boolean {
  if (!DISCOVERABLE_APIS.has(form.api)) return false
  if (original === undefined) return true // adding, or the edited id is stale
  return (original.baseUrl || '') !== form.baseUrl.trim() || original.api !== form.api
}

// ---------------------------------------------------------------------------
// Backend round trips
// ---------------------------------------------------------------------------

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

/**
 * Read the freshest YAML, guard against a dirty Advanced-pane draft (it lives
 * only in the store), apply the patch, and save through settings.save. The
 * backend re-validates; problems come back as the message to show. Resolves
 * to null on success.
 */
async function persistOnce(client: BackendClient, patch: (yaml: string) => string): Promise<string | null> {
  const cur = await client.command<{ yaml: string }>(Cmd.SettingsGet, {})
  if (!cur.ok || !cur.payload) return cur.error?.message ?? 'failed to read settings'
  if (store.state.settingsDraft != null && store.state.settingsDraft !== cur.payload.yaml) {
    return 'Save or discard your unsaved changes in Settings → Advanced first'
  }
  const resp = await client.command<SettingsValidateResult>(Cmd.SettingsSave, { yaml: patch(cur.payload.yaml) })
  if (resp.ok) return null
  return saveFailureMessage(resp)
}

/**
 * The settings.get → settings.save round trips run one at a time, in call
 * order (review finding): a remove and a concurrent edit-submit (or a second
 * remove) each read the freshest YAML only after the previous save landed, so
 * a stale base can never win and resurrect a removed provider. The UI's
 * single mutation lock keeps the section serialized; this is the
 * action-level backstop for the same invariant.
 */
let persistChain: Promise<unknown> = Promise.resolve()

export function persist(client: BackendClient, patch: (yaml: string) => string): Promise<string | null> {
  const run = persistChain.then(
    () => persistOnce(client, patch),
    () => persistOnce(client, patch),
  )
  persistChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/** A rejected save shows the validator's problems joined, else the raw error. */
function saveFailureMessage(resp: { payload?: SettingsValidateResult; error?: { message?: string } }): string {
  const problems = resp.payload?.problems?.map((p) => p.message).join(' · ')
  return problems || resp.error?.message || 'save failed'
}

/** Persist a provider upsert (used by save and refresh-models). */
export function persistUpsert(client: BackendClient, draft: CustomProviderDraft): Promise<string | null> {
  return persist(client, (yaml) => upsertProvider(yaml, draft))
}
/** Headers map → the form's "Key: value" line format. */
export function headersToText(headers: Record<string, string> | undefined): string {
  return Object.entries(headers ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n')
}
