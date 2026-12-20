import { useCallback, useEffect, useState } from 'react'
import { BackendClient } from '../../backend'
import { Cmd, type CustomProviderInfo, type CustomProviderListResult } from '../../protocol'
import { store } from '../../store'
import { removeProvider } from '../../yaml-patch'
import { Label } from './pieces'
import {
  EMPTY_FORM,
  buildDraft,
  discover,
  discoverPayload,
  draftWithModels,
  editedProvider,
  formFromProvider,
  headersToText,
  parseHeaders,
  persist,
  persistUpsert,
  shouldDiscover,
  validateForm,
  type DraftForm,
} from './custom-provider-utils'
import { ProviderRow } from './custom-provider-row'
import { ProviderForm } from './custom-provider-form'

/**
 * Settings → Provider pane: custom-providers section (issue #105).
 *
 * Lists the providers: entries defined in settings.yaml, with add/edit/
 * remove and automatic model discovery for the OpenAI-compatible API
 * formats. Persistence is a structured upsert against the live YAML
 * (yaml-patch's upsertProvider/removeProvider) saved through the existing
 * settings.save flow, so comments survive and the backend validator runs.
 * The Advanced pane stays the escape hatch for raw fields (Extra
 * passthrough, contextWindow, …). All pure logic lives in
 * `custom-provider-utils.ts`.
 */
export function CustomProvidersSection({ client }: { client: BackendClient }) {
  const [meta, setMeta] = useState<CustomProviderListResult | null>(null)
  const [form, setForm] = useState<DraftForm | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshingId, setRefreshingId] = useState<string | null>(null)

  // The single mutation lock (review finding): while a settings round trip —
  // add/edit/remove — or a model discovery is in flight, every other provider
  // mutation stays locked, so no two settings.get → settings.save cycles can
  // interleave and a stale base can never resurrect a removed provider.
  const mutating = busy || refreshingId !== null

  const refresh = useCallback(() => {
    void client
      .command<CustomProviderListResult>(Cmd.CustomProviderList, {})
      .then((resp) => {
        if (resp.ok && resp.payload) setMeta(resp.payload)
      })
      .catch(() => {
        /* the section simply stays empty until the next refresh */
      })
  }, [client])

  // Load on mount; refresh() re-reads after each add/edit/remove below.
  // (A save made elsewhere — e.g. the Advanced pane — is picked up on the
  // next remount.)
  useEffect(() => {
    refresh()
  }, [refresh])

  const save = async () => {
    if (!form || mutating) return
    const invalid = validateForm(form, meta?.builtinIds ?? [])
    if (invalid) {
      setError(invalid)
      return
    }
    const headers = parseHeaders(form.headersText) as Record<string, string>

    setBusy(true)
    setError(null)
    try {
      let models = form.models
      // Automatic discovery for OpenAI-compatible formats only when adding,
      // or when the endpoint/API actually changed on edit — otherwise the
      // hand-added models and their reasoning flags persist as-is.
      // Failures surface as a notification (never a silent empty list) and
      // the save proceeds without fresh models — validation only warns
      // until models exist.
      if (shouldDiscover(form, editedProvider(meta, form.editingId))) {
        const discovered = await discover(client, discoverPayload(form, headers))
        if (discovered.ok) {
          models = discovered.models.map((m) => ({ id: m.id, reasoning: m.reasoning }))
        } else {
          store.pushNotification('error', `model discovery failed: ${discovered.message}`)
        }
      }
      const message = await persistUpsert(client, buildDraft(form, headers, models))
      if (message) {
        setError(message)
        return
      }
      setForm(null)
      refresh()
    } finally {
      setBusy(false)
    }
  }

  const remove = async (id: string) => {
    if (mutating) return
    setBusy(true)
    setError(null)
    try {
      const message = await persist(client, (yaml) => removeProvider(yaml, id))
      if (message) {
        setError(message)
        return
      }
      refresh()
    } finally {
      setBusy(false)
    }
  }

  /** "Refresh models": re-run discovery for one existing provider. */
  const refreshModels = async (p: CustomProviderInfo) => {
    if (mutating) return
    setRefreshingId(p.id)
    try {
      const headers = parseHeaders(headersToText(p.headers)) as Record<string, string>
      const discovered = await discover(client, {
        baseUrl: p.baseUrl ?? '',
        api: p.api ?? '',
        apiKey: p.apiKey || undefined,
        authHeader: p.authHeader,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
      })
      if (!discovered.ok) {
        store.pushNotification('error', `model discovery failed: ${discovered.message}`)
        return
      }
      const message = await persistUpsert(client, draftWithModels(p, discovered.models))
      if (message) {
        store.pushNotification('error', message)
        return
      }
      store.pushNotification('info', `discovered ${discovered.models.length} models for ${p.id}`)
      refresh()
    } finally {
      setRefreshingId(null)
    }
  }

  const providers = meta?.providers ?? []

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <Label>Custom providers</Label>
        {form === null && (
          <button
            onClick={() => {
              setError(null)
              setForm({ ...EMPTY_FORM })
            }}
            disabled={mutating}
            className="rounded-lg border border-line px-2 py-1 text-xs text-mute hover:text-ink hover:bg-surface2 transition-colors disabled:opacity-50"
          >
            Add provider
          </button>
        )}
      </div>

      {providers.length === 0 && form === null && (
        <p className="text-xs text-faint">
          none defined — add an endpoint (base URL + API format + token) to use it alongside built-in providers
        </p>
      )}

      {providers.map((p) => (
        <ProviderRow
          key={p.id}
          provider={p}
          busy={mutating}
          discovering={refreshingId === p.id}
          onEdit={() => {
            setError(null)
            setForm(formFromProvider(p))
          }}
          onRemove={() => void remove(p.id)}
          onRefreshModels={() => void refreshModels(p)}
        />
      ))}

      {form !== null && (
        <ProviderForm
          form={form}
          apis={meta?.apis ?? []}
          busy={mutating}
          error={error}
          onChange={(patch) => setForm((f) => (f ? { ...f, ...patch } : f))}
          onCancel={() => {
            setForm(null)
            setError(null)
          }}
          onSave={() => void save()}
        />
      )}
    </section>
  )
}
