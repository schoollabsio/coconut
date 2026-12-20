/**
 * Custom-provider backend round trips (issue #105): model discovery
 * (custom_provider.discover_models) and the structured settings.yaml upsert
 * through the existing settings.save flow — no parallel write path. Adding,
 * editing or removing a custom provider patches the live `providers:` block
 * (provider-yaml-write.ts via yaml-patch.ts); discovery failures surface as
 * notifications, never as silent empty lists.
 */
import { BackendClient } from '../../backend'
import {
  Cmd,
  type CommandResponse,
  type CustomProviderDiscoverPayload,
  type CustomProviderDiscoverResult,
  type CustomProviderInfoResult,
  type SettingsValidateResult,
} from '../../protocol'
import { store } from '../../store'
import {
  readProviders,
  removeProvider,
  upsertProvider,
  type CustomProviderDraft,
  type CustomProviderModel,
} from '../../yaml-patch'
import {
  draftFromForm,
  mergeModels,
  parseModelIdsText,
  validateForm,
  type ProviderFormFields,
} from './custom-provider-fields'

/** Discovery result: either the ids or the message to notify with. */
export type DiscoverOutcome = { ids: string[] } | { error: string }

/** Probe an endpoint for model ids (custom_provider.discover_models). */
export async function discoverModelIds(
  client: BackendClient,
  payload: CustomProviderDiscoverPayload,
): Promise<DiscoverOutcome> {
  try {
    const resp = await client.command<CustomProviderDiscoverResult>(Cmd.CustomProviderDiscover, payload)
    if (!resp.ok) return { error: resp.error?.message ?? 'model discovery failed' }
    return { ids: resp.payload?.models ?? [] }
  } catch (err) {
    return { error: String(err) }
  }
}

/** Read the freshest YAML, guard a dirty Advanced-pane draft, patch the
 *  providers: block and save. A patch returning null skips the save (the
 *  write is no longer warranted). Resolves to null on success (or skip) or
 *  the message to notify with. */
async function patchAndSave(client: BackendClient, patch: (yaml: string) => string | null): Promise<string | null> {
  const cur = await client.command<{ yaml: string }>(Cmd.SettingsGet, {})
  if (!cur.ok || !cur.payload) return cur.error?.message ?? 'failed to read settings'
  const pendingDraft = store.state.settingsDraft
  if (pendingDraft != null && pendingDraft !== cur.payload.yaml) {
    return 'Save or discard your unsaved changes in Settings → Advanced first'
  }
  let next: string | null
  try {
    next = patch(cur.payload.yaml)
  } catch (err) {
    return String(err)
  }
  if (next == null) return null
  const resp = await client.command<SettingsValidateResult>(Cmd.SettingsSave, { yaml: next })
  if (resp.ok) return null
  return saveFailureMessage(resp)
}

/** Upsert a custom-provider entry into the live settings.yaml and save.
 *  `onlyIfPresent` re-checks the entry against the freshest YAML just before
 *  writing: when the id is gone (removed/renamed mid-flight) the stale entry
 *  is not resurrected. */
export function saveCustomProvider(
  client: BackendClient,
  entry: CustomProviderDraft,
  onlyIfPresent?: string,
): Promise<string | null> {
  return patchAndSave(client, (yaml) => {
    if (onlyIfPresent != null && !readProviders(yaml).some((p) => p.id === onlyIfPresent)) return null
    return upsertProvider(yaml, entry)
  })
}

/** Remove a custom provider from the live YAML and save (same guards). */
export function removeCustomProvider(client: BackendClient, id: string): Promise<string | null> {
  return patchAndSave(client, (yaml) => removeProvider(yaml, id))
}

/** The validator's problems joined, else the raw error, else a generic line. */
function saveFailureMessage(resp: CommandResponse<SettingsValidateResult>): string {
  const problems = resp.payload?.problems?.map((p) => p.message).join(' · ')
  return problems || resp.error?.message || 'settings save failed'
}

/** The entry's model list: discovered (OpenAI-style formats) or taken from
 *  the manual textarea. A discovery failure notifies and keeps the previous
 *  models — a fresh add then saves with zero models, which the validator
 *  accepts with a warning (issue #105 open question 1, option a). */
async function resolveFormModels(
  client: BackendClient,
  modelsText: string,
  draft: CustomProviderDraft,
  discoverable: boolean,
  previousModels: CustomProviderModel[],
): Promise<CustomProviderModel[]> {
  if (!discoverable) return mergeModels(parseModelIdsText(modelsText), previousModels)
  const outcome = await discoverModelIds(client, {
    baseUrl: draft.baseUrl ?? '',
    api: draft.api ?? '',
    apiKey: draft.apiKey,
    headers: draft.headers,
  })
  if ('error' in outcome) {
    store.pushNotification('error', `Model discovery failed for ${draft.id}: ${outcome.error}`)
    return previousModels
  }
  return mergeModels(outcome.ids, previousModels)
}

/**
 * The add/edit submit flow: validate, discover (OpenAI-style formats) or take
 * the manual model list, then upsert + save. Resolves to the message to show
 * in the form (validation / header-parse errors) or null on success —
 * discovery and save failures are notified.
 */
export async function submitCustomProviderForm(
  client: BackendClient,
  fields: ProviderFormFields,
  previous: CustomProviderDraft | undefined,
  info: CustomProviderInfoResult,
  existingIds: string[],
): Promise<string | null> {
  const problem = validateForm(fields, info.apis, info.builtinProviders, existingIds, previous?.id ?? null)
  if (problem) return problem
  let draft: CustomProviderDraft
  try {
    draft = draftFromForm(fields, [], previous)
  } catch (err) {
    return String(err)
  }
  draft.models = await resolveFormModels(
    client,
    fields.modelsText,
    draft,
    info.discoverableApis.includes(draft.api ?? ''),
    previous?.models ?? [],
  )
  return saveCustomProvider(client, draft)
}

/** The list's "Refresh models" action: re-discover and save. No-op (and
 *  never offered by the UI) for formats without automatic discovery. Before
 *  saving, the entry is re-checked against the freshest YAML: if it was
 *  removed (or renamed) while discovery was in flight, the stale entry is
 *  dropped instead of resurrecting it over the removal. */
export async function refreshCustomProviderModels(
  client: BackendClient,
  entry: CustomProviderDraft,
  discoverableApis: string[],
): Promise<void> {
  if (!discoverableApis.includes(entry.api ?? '')) return
  const outcome = await discoverModelIds(client, {
    baseUrl: entry.baseUrl ?? '',
    api: entry.api ?? '',
    apiKey: entry.apiKey,
    headers: entry.headers,
  })
  if ('error' in outcome) {
    store.pushNotification('error', `Model discovery failed for ${entry.id}: ${outcome.error}`)
    return
  }
  const saveErr = await saveCustomProvider(client, { ...entry, models: mergeModels(outcome.ids, entry.models) }, entry.id)
  if (saveErr) store.pushNotification('error', saveErr)
}