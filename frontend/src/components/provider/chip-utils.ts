/**
 * Pure chip logic, kept out of the component so ProviderModelPicker stays a
 * thin render: the derivations below read backend state, and saveSelection
 * owns the read-guard-save round trip.
 */
import { BackendClient } from '../../backend'
import {
  Cmd,
  type AuthModel,
  type AuthStatusResult,
  type CommandResponse,
  type SettingsValidateResult,
} from '../../protocol'
import { modelDisplayName, resolveModelId } from '../../model-ref'
import { withProviderModel } from '../../yaml-patch'
import { store } from '../../store'

export function activeSelection(status: AuthStatusResult | null) {
  const activeId = status?.activeProvider ?? ''
  const active = status?.providers.find((p) => p.id === activeId) ?? null
  return {
    activeId,
    active,
    configured: !!active?.configured,
    activeModel: status?.activeModel ?? '',
  }
}

/** The model half shows the friendly name and keeps the raw id as the tooltip. */
export function chipLabels(activeModel: string, activeId: string, activeModels: AuthModel[]) {
  if (!activeModel) return { currentModelId: '', modelLabel: 'choose model…' }
  return {
    currentModelId: resolveModelId(activeModel, activeId, activeModels),
    modelLabel: modelDisplayName(activeModel, activeId, activeModels),
  }
}

export function chipClass(busy: boolean): string {
  return `flex flex-wrap items-center gap-1.5 min-w-0 rounded-md px-2 py-1 transition-colors ${busy ? 'opacity-60' : ''}`
}

export function dotClass(configured: boolean): string {
  return `w-1.5 h-1.5 rounded-full shrink-0 ${configured ? 'bg-accent' : 'bg-faint'}`
}

export function modelTitle(configured: boolean, currentModelId: string): string {
  return configured ? `Model: ${currentModelId || 'unset'} — click to pick` : 'Sign in to pick a model'
}

/** An unset model is a warning the session cannot run yet; a set one is plain text. */
export function modelClass(hasModel: boolean): string {
  const tone = hasModel ? 'text-mute hover:text-ink' : 'text-warn hover:text-ink'
  return `font-mono whitespace-nowrap text-xs rounded px-0.5 -mx-0.5 transition-colors disabled:text-faint ${tone}`
}

/**
 * Pull the freshest YAML, guard against a dirty Advanced-pane draft (it lives
 * only in the store — the on-disk YAML never includes it), then save the new
 * selection. Failures surface as notifications, never as throws.
 */
export async function saveSelection(client: BackendClient, provider: string, model: string | null): Promise<void> {
  const cur = await client.command<{ yaml: string }>(Cmd.SettingsGet, {})
  if (!cur.ok || !cur.payload) {
    store.pushNotification('error', cur.error?.message ?? 'failed to read settings')
    return
  }
  const pendingDraft = store.state.settingsDraft
  if (pendingDraft != null && pendingDraft !== cur.payload.yaml) {
    store.pushNotification('warning', 'Unsaved changes in Settings → Advanced — save or discard them first')
    return
  }
  const next = withProviderModel(cur.payload.yaml, provider, model)
  const resp = await client.command<SettingsValidateResult>(Cmd.SettingsSave, { yaml: next })
  if (!resp.ok) {
    store.pushNotification('error', saveFailureMessage(resp))
  }
}

/** The validator's problems joined, else the raw error, else a generic line. */
function saveFailureMessage(resp: CommandResponse<SettingsValidateResult>): string {
  const problems = resp.payload?.problems?.map((p) => p.message).join(' · ')
  return problems || resp.error?.message || 'settings save failed'
}
