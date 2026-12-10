import type { AuthModel } from './protocol'

/**
 * model-ref — helpers for the settings.yaml `model:` value, which may be a
 * bare id (`kimi-k3`), provider-prefixed (`github-copilot/kimi-k3`), or
 * suffixed (`kimi-k3:thinking`). AuthModel.id is always the bare id.
 */

/** Strip any `:suffix` and the active provider's `provider/` prefix so the
 *  result can be matched against AuthModel.id. A prefix naming a DIFFERENT
 *  provider is left intact — it can't match this provider's models. */
export function stripModelRef(model: string, provider: string): string {
  let m = model
  const colon = m.lastIndexOf(':')
  if (colon > 0) m = m.slice(0, colon)
  const prefix = `${provider}/`
  if (provider && m.startsWith(prefix)) m = m.slice(prefix.length)
  return m
}

/** Find the AuthModel a stored model ref resolves to. Custom providers (e.g.
 *  llama) may store vendor-prefixed ids (ggml-org/...) in yaml while the
 *  catalog returns bare ids, so we try stripped first, then the full raw value,
 *  then a bare id derived by dropping any leading prefix. */
function findModel(stripped: string, model: string, models: AuthModel[]): AuthModel | undefined {
  const found = models.find((m) => m.id === stripped) ?? models.find((m) => m.id === model)
  if (found) return found
  const slash = stripped.indexOf('/')
  if (slash > 0) {
    const bare = stripped.slice(slash + 1)
    return models.find((m) => m.id === bare) ?? models.find((m) => m.id === stripped.slice(0, slash) + '/' + bare)
  }
  return undefined
}

/** Canonical catalog id for a stored model ref: the matched AuthModel.id, or the
 *  stripped value when no model matches. '' for an unset model. */
export function resolveModelId(model: string, provider: string, models: AuthModel[]): string {
  if (!model) return ''
  const stripped = stripModelRef(model, provider)
  const found = findModel(stripped, model, models)
  return found ? found.id : stripped
}

/** Display name for a stored model ref: the friendly name when the
 *  provider's model list is loaded and names it differently, else the bare
 *  id. Returns '' for an unset model. */
export function modelDisplayName(model: string, provider: string, models: AuthModel[]): string {
  if (!model) return ''
  const stripped = stripModelRef(model, provider)
  const found = findModel(stripped, model, models)
  const resultId = found ? found.id : stripped
  return found && found.name && found.name !== found.id ? found.name : resultId
}
