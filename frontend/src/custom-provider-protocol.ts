// Custom-provider wire shapes (settings.yaml providers: entries — issue
// #105). Kept out of src/protocol.ts so that file stays under its max-lines
// ratchet (#126); protocol.ts re-exports these types so existing imports
// from '../../protocol' keep working unchanged.

/** custom_provider.discover_models request: probe an OpenAI-style endpoint. */
export interface CustomProviderDiscoverPayload {
  baseUrl: string
  api: string
  apiKey?: string
  headers?: Record<string, string>
}

/** custom_provider.discover_models result: discovered model ids. */
export interface CustomProviderDiscoverResult {
  models: string[]
}

/** custom_provider.info result: the custom-provider form's option sets. */
export interface CustomProviderInfoResult {
  /** pi's known API formats (the form's api dropdown). */
  apis: string[]
  /** Formats that support automatic model discovery (openai-completions/responses). */
  discoverableApis: string[]
  /** pi's built-in provider ids — custom-provider ids must not collide. */
  builtinProviders: string[]
}