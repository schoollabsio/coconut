/**
 * Pure selector logic, kept out of the components so ProviderModelCombobox /
 * ThinkingControl stay thin renders: the derivations below read backend state,
 * and saveSelection owns the read-guard-save round trip.
 */
import { BackendClient } from '../../backend'
import { type AuthModel, type AuthStatusResult } from '../../protocol'
import { modelDisplayName, resolveModelId } from '../../model-ref'
import { withProviderModel } from '../../yaml-patch'
import { persistSettingsPatch } from './settings-persist'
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

/** The model segment shows the friendly name and keeps the raw id as the tooltip. */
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

/**
 * Pull the freshest YAML, guard against a dirty Advanced-pane draft (it lives
 * only in the store — the on-disk YAML never includes it), then save the new
 * selection, through the shared settings persist round trip. Failures surface
 * as notifications, never as throws: the draft-guard refusal is a warning,
 * read and save failures are errors.
 */
export async function saveSelection(client: BackendClient, provider: string, model: string | null): Promise<void> {
  const result = await persistSettingsPatch(client, (yaml) => withProviderModel(yaml, provider, model))
  if (!result.ok) {
    store.pushNotification(result.kind === 'draft-guard' ? 'warning' : 'error', result.message)
  }
}
