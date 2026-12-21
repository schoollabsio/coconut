import { BackendClient } from '../../backend'
import { withProviderModel } from '../../yaml-patch'
import { persistSettingsPatch } from './settings-persist'

/**
 * Whether Apply can run at all: a provider must be selected, and if the
 * provider listed models one must be picked too (a provider that lists none
 * still applies, leaving `model:` unset). The panel adds "not busy" and "no
 * login in flight" on top of this.
 */
export function readyToApply(provider: string, model: string, hasModels: boolean): boolean {
  return !!provider && (!hasModels || !!model)
}

/**
 * Rewrite the live settings.yaml with the chosen provider/model and save it.
 * The round trip — re-read the freshest text, refuse over a dirty
 * Advanced-pane draft, save, format failures — lives in the shared settings
 * persist helper. Resolves to null on success, or to the one-line message to
 * show instead.
 */
export async function saveProviderModel(
  client: BackendClient,
  provider: string,
  model: string,
): Promise<string | null> {
  const result = await persistSettingsPatch(client, (yaml) => withProviderModel(yaml, provider, model || null))
  return result.ok ? null : result.message
}
