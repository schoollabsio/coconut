import { BackendClient } from '../../backend'
import { Cmd } from '../../protocol'

export function readyToApply(provider: string, model: string, hasModels: boolean): boolean {
  return !!provider && (!hasModels || !!model)
}

export async function saveProviderModel(
  client: BackendClient,
  provider: string,
  model: string,
): Promise<string | null> {
  try {
    const resp = await client.command(Cmd.ConfigurationSelect, { provider, model })
    return resp.ok ? null : resp.error?.message ?? 'failed to select provider/model'
  } catch (err) {
    return String(err)
  }
}
