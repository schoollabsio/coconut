// Custom-provider wire shapes (providers: entries in settings.yaml — issue
// #105). Kept out of src/protocol.ts so that file stays under its max-lines
// ratchet; protocol.ts re-exports these types so existing imports from
// '../../protocol' keep working unchanged.
import type { AuthModel } from './protocol'

/** One custom provider as the settings UI sees it (mirrors internal/protocol). */
export interface CustomProviderInfo {
  id: string; name?: string
  baseUrl?: string; api?: string; apiKey?: string
  /** Entry fields the form does not edit; carried through saves verbatim
   *  (authHeader flag, Extra passthrough keys, raw per-model maps with
   *  arbitrary keys like name/contextWindow) so edits never drop them. */
  authHeader?: boolean
  extra?: Record<string, unknown>
  headers?: Record<string, string>; models?: AuthModel[]
  rawModels?: Record<string, unknown>[]
}

export interface CustomProviderListResult {
  providers: CustomProviderInfo[]
  apis: string[] // pi's known API formats (the add/edit form's dropdown)
  builtinIds: string[] // built-in provider ids a custom id must not shadow
}

export interface CustomProviderDiscoverPayload {
  baseUrl: string; api: string; apiKey?: string
  /** Mirrors the entry's authHeader: discovery must not send an
   *  Authorization header when the provider disabled it. */
  authHeader?: boolean
  headers?: Record<string, string>
}

export interface CustomProviderDiscoverResult {
  models: AuthModel[] // discovered ids, reasoning:false
}
