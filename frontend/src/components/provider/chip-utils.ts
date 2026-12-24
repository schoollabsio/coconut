/**
 * Pure selector logic, kept out of the components so ProviderModelCombobox /
 * ThinkingControl stay thin renders: the derivations below read backend state,
 * and saveSelection owns the read-guard-save round trip.
 */
import { BackendClient } from '../../backend'
import { type AuthModel, type AuthStatusResult } from '../../protocol'
import { modelDisplayName, resolveModelId } from '../../model-ref'
import { saveProviderModel } from './apply-provider-model'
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
 * Save the new provider/model selection through the structured backend
 * command. Failures surface as notifications, never as throws.
 */
export async function saveSelection(client: BackendClient, provider: string, model: string | null): Promise<void> {
  const message = await saveProviderModel(client, provider, model ?? '')
  if (message) store.pushNotification('error', message)
}
