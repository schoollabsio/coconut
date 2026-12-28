import { useCallback, useEffect, useState } from 'react'
import { BackendClient } from '../../backend'
import { Cmd, type CustomProviderDiscoverPayload, type CustomProviderInfo, type CustomProviderListResult, type CustomProviderModelInput } from '../../protocol'
import { store } from '../../store'
import { Label } from './pieces'
import {
  BUTTON_CLASS,
  EMPTY_FORM,
  buildSavePayload,
  discover,
  discoverPayload,
  discoveryFailureMessage,
  editedProvider,
  formFromProvider,
  parseHeaders,
  providerDiscoverPayload,
  providerSavePayload,
  removeProvider,
  saveProvider,
  shouldDiscover,
  toProviderModels,
  validateForm,
  type DraftForm,
} from './custom-provider-utils'
import { ProviderRow } from './custom-provider-row'
import { ProviderForm } from './custom-provider-form'

// Row actions (Remove, Refresh models) stay reachable while the edit form is
// open, so their errors must never be hidden behind it: the alert renders
// whenever an error is set, regardless of the form's state.
function CustomProviderError({ error }: { error: string | null }) {
  if (error === null) return null
  return <p role="alert" className="text-xs text-danger">{error}</p>
}

export function CustomProvidersSection({ client }: { client: BackendClient }) {
  const [meta, setMeta] = useState<CustomProviderListResult | null>(null)
  const [form, setForm] = useState<DraftForm | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshingId, setRefreshingId] = useState<string | null>(null)
  const mutating = busy || refreshingId !== null

  const refresh = useCallback(() => {
    void client.command<CustomProviderListResult>(Cmd.CustomProviderList, {}).then((resp) => {
      if (resp.ok && resp.payload) setMeta(resp.payload)
    }).catch(() => {
      // The section stays empty until the next explicit refresh.
    })
  }, [client])

  useEffect(() => refresh(), [refresh])

  // One discovery round shared by the save and refresh-models flows: runs the
  // backend call, normalizes the returned models, and emits the single
  // "model discovery failed" notification. Returns null on failure so each
  // flow can decide whether to abort or fall back to its current models.
  const discoverModels = async (
    payload: CustomProviderDiscoverPayload,
  ): Promise<CustomProviderModelInput[] | null> => {
    const discovered = await discover(client, payload)
    if (!discovered.ok) {
      store.pushNotification('error', discoveryFailureMessage(discovered.message))
      return null
    }
    return toProviderModels(discovered.models)
  }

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
      if (shouldDiscover(form, editedProvider(meta, form.editingId))) {
        const discovered = await discoverModels(discoverPayload(form, headers))
        if (discovered) models = discovered
      }
      const message = await saveProvider(client, buildSavePayload(form, headers, models))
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
      const message = await removeProvider(client, id)
      refresh()
      if (message) {
        setError(message)
        return
      }
    } finally {
      setBusy(false)
    }
  }

  const refreshModels = async (p: CustomProviderInfo) => {
    if (mutating) return
    setRefreshingId(p.id)
    try {
      const discovered = await discoverModels(providerDiscoverPayload(p))
      if (!discovered) return
      const message = await saveProvider(client, providerSavePayload(p, discovered))
      if (message) {
        store.pushNotification('error', message)
        return
      }
      store.pushNotification('info', `discovered ${discovered.length} models for ${p.id}`)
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
            className={BUTTON_CLASS}
          >
            Add provider
          </button>
        )}
      </div>
      <CustomProviderError error={error} />
      {providers.length === 0 && form === null && (
        <p className="text-xs text-faint">none defined — add a base URL, API format, and optional token</p>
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
