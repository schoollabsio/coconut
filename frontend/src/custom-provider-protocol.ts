// Custom-provider wire shapes (providers: entries in settings.yaml — issue
// #105). Kept out of src/protocol.ts so that file stays under its max-lines
// ratchet; protocol.ts re-exports these types so existing imports from
// '../../protocol' keep working unchanged.
import type { AuthModel } from './protocol'

/** One custom provider as the settings UI sees it (mirrors internal/protocol). */
export interface CustomProviderInfo {
  id: string; name?: string
  baseUrl?: string; api?: string; apiKey?: string
  headers?: Record<string, string>; models?: AuthModel[]
}

export interface CustomProviderListResult {
  providers: CustomProviderInfo[]
  apis: string[] // pi's known API formats (the add/edit form's dropdown)
  builtinIds: string[] // built-in provider ids a custom id must not shadow
}

export interface CustomProviderDiscoverPayload {
  baseUrl: string; api: string; apiKey?: string; headers?: Record<string, string>
}

export interface CustomProviderDiscoverResult {
  models: AuthModel[] // discovered ids, reasoning:false
}
