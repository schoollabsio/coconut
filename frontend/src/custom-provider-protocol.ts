// Secret-free custom-provider wire shapes. Credentials are entered in local
// form state and sent only to the backend; list responses never contain them.
import type { AuthModel } from './protocol'

export interface CustomProviderInfo {
  id: string
  name?: string
  baseUrl?: string
  api?: string
  hasApiKey: boolean
  protectedHeaders?: string[]
  authHeader?: boolean
  headers?: Record<string, string>
  models?: AuthModel[]
}

export interface CustomProviderListResult {
  providers: CustomProviderInfo[]
  apis: string[]
  builtinIds: string[]
}

export interface CustomProviderDiscoverPayload {
  baseUrl: string
  api: string
  /** Request-only compatibility for a newly entered, not-yet-saved token. */
  apiKey?: string
  /** Prefer this so the backend can supply an already-saved credential. */
  providerId?: string
  authHeader?: boolean
  headers?: Record<string, string>
}

export interface CustomProviderModelInput {
  id: string
  name?: string
  contextWindow?: number
  /** Omitted means default on; false is an explicit unchecked value. */
  reasoning?: boolean
}

export interface CustomProviderSavePayload {
  id: string
  originalId?: string
  name?: string
  baseUrl: string
  api: string
  authHeader?: boolean
  /** Empty preserves a saved token; clearApiKey explicitly removes it. */
  apiKey?: string
  clearApiKey?: boolean
  headers?: Record<string, string>
  models: CustomProviderModelInput[]
}

export interface CustomProviderRemovePayload {
  id: string
}

export interface CustomProviderDiscoverResult {
  models: AuthModel[] // discovered ids default to reasoning:true
}
