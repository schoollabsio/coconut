import { useEffect, useMemo, useState } from 'react'
import { BackendClient } from '../../backend'
import { Cmd, type CustomProviderInfoResult } from '../../protocol'
import { store, useUIState } from '../../store'
import { readProviders, type CustomProviderDraft } from '../../yaml-patch'
import { CustomProviderForm } from './custom-provider-form'
import { CustomProviderRow } from './custom-provider-row'
import { refreshCustomProviderModels, removeCustomProvider, submitCustomProviderForm } from './custom-provider-actions'
import { emptyForm, type ProviderFormFields } from './custom-provider-fields'
import { Label } from './pieces'

/**
 * Settings → Provider → Custom providers (issue #105): list / add / edit /
 * remove of the settings.yaml `providers:` entries that are not built-in ids,
 * with model discovery for the OpenAI-style formats. Persistence is the
 * structured yaml-patch upsert through settings.save (see
 * custom-provider-actions.ts); discovery failures surface as notifications.
 * The Advanced pane stays the raw-YAML escape hatch for the same block.
 */

interface FormState {
  mode: 'closed' | 'add' | 'edit'
  editingId: string | null
  fields: ProviderFormFields
}

const closedForm: FormState = { mode: 'closed', editingId: null, fields: emptyForm }

function fieldsFromDraft(d: CustomProviderDraft): ProviderFormFields {
  return {
    id: d.id,
    name: d.name ?? '',
    baseUrl: d.baseUrl ?? '',
    api: d.api ?? '',
    apiKey: d.apiKey ?? '',
    headersText: Object.entries(d.headers ?? {})
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n'),
    modelsText: d.models.map((m) => m.id).join('\n'),
  }
}

/** readProviders that never throws — an unparseable providers: line reads as
 *  "no providers" and the section surfaces the error instead. */
function parseProviderEntries(yaml: string): { entries: CustomProviderDraft[]; error: string | null } {
  try {
    return { entries: readProviders(yaml), error: null }
  } catch (err) {
    return { entries: [], error: String(err) }
  }
}

/** Whether an api format auto-discovers models (null info = not loaded yet). */
function isDiscoverable(info: CustomProviderInfoResult | null, api: string | undefined): boolean {
  return !!info && info.discoverableApis.includes(api ?? '')
}

/** The single mutation lock for provider mutations (finding 6): a form
 *  submit is in flight, or a model discovery is running. */
function isMutating(busy: boolean, refreshingId: string | null): boolean {
  return busy || refreshingId !== null
}

/** When the panel asks to edit a specific provider (its card's Edit button),
 *  open the edit form for it; fires once per editRequest. */
function useEditFormRequest(
  editRequest: string | null,
  entries: CustomProviderDraft[],
  onEditHandled: () => void,
  openEdit: (entry: CustomProviderDraft) => void,
): void {
  useEffect(() => {
    if (editRequest == null) return
    const entry = entries.find((p) => p.id === editRequest)
    if (entry) openEdit(entry)
    onEditHandled()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editRequest])
}

/** The custom-provider form's option sets (custom_provider.info), fetched
 *  once; null until it lands (the add form stays disabled). */
export function useCustomProviderInfo(client: BackendClient): CustomProviderInfoResult | null {
  const [info, setInfo] = useState<CustomProviderInfoResult | null>(null)
  useEffect(() => {
    let cancelled = false
    void client
      .command<CustomProviderInfoResult>(Cmd.CustomProviderInfo, {})
      .then((resp) => {
        if (!cancelled && resp.ok && resp.payload) setInfo(resp.payload)
      })
      .catch(() => {
        /* the add form stays disabled; the list still renders */
      })
    return () => {
      cancelled = true
    }
  }, [client])
  return info
}

export function CustomProviders({
  client,
  info,
  editRequest,
  onEditHandled,
}: {
  client: BackendClient
  info: CustomProviderInfoResult | null
  /** Id to open the edit form for (set from the selected provider's card). */
  editRequest: string | null
  onEditHandled: () => void
}) {
  const settingsYaml = useUIState((s) => s.settingsYaml)
  const [form, setForm] = useState<FormState>(closedForm)
  const [formError, setFormError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [refreshingId, setRefreshingId] = useState<string | null>(null)
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null)

  const parsed = useMemo(() => parseProviderEntries(settingsYaml ?? ''), [settingsYaml])

  // Built-in ids under providers: are endpoint overrides — Advanced-pane
  // territory, not listed here.
  const entries = info ? parsed.entries.filter((e) => !info.builtinProviders.includes(e.id)) : parsed.entries

  // Single mutation lock: Add/Edit/Remove/submit stay locked while a
  // discovery is in flight, so a finishing refresh cannot upsert a stale
  // entry over a concurrent remove/edit.
  const mutating = isMutating(busy, refreshingId)

  const openForm = (mode: 'add' | 'edit', entry?: CustomProviderDraft) => {
    setForm({
      mode,
      editingId: mode === 'edit' && entry ? entry.id : null,
      fields: entry ? fieldsFromDraft(entry) : closedForm.fields,
    })
    setFormError(null)
  }

  // "Edit" on the selected provider's card opens the form for that entry.
  useEditFormRequest(editRequest, parsed.entries, onEditHandled, (entry) => openForm('edit', entry))

  const submit = async () => {
    if (!info || mutating) return
    setBusy(true)
    setFormError(null)
    try {
      const previous = parsed.entries.find((p) => p.id === form.editingId)
      const problem = await submitCustomProviderForm(client, form.fields, previous, info, parsed.entries.map((p) => p.id))
      if (problem) setFormError(problem)
      else setForm(closedForm)
    } finally {
      setBusy(false)
    }
  }

  const refresh = async (entry: CustomProviderDraft) => {
    if (!info || mutating) return
    setRefreshingId(entry.id)
    try {
      await refreshCustomProviderModels(client, entry, info.discoverableApis)
    } finally {
      setRefreshingId(null)
    }
  }

  const remove = async (id: string) => {
    if (mutating) return
    const saveErr = await removeCustomProvider(client, id)
    setConfirmRemoveId(null)
    if (saveErr) store.pushNotification('error', saveErr)
  }

  const formDiscoverable = isDiscoverable(info, form.fields.api.trim())
  const addBtn = 'px-2 py-1 rounded-md text-xs text-mute hover:text-ink hover:bg-surface2 transition-colors disabled:opacity-50'

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <Label>Custom providers</Label>
        <button onClick={() => openForm('add')} disabled={!info || mutating || form.mode !== 'closed'} className={addBtn}>
          + Add
        </button>
      </div>
      {!info && <p className="text-xs text-faint">loading provider formats…</p>}
      {parsed.error && <p className="text-xs text-danger">{parsed.error}</p>}
      {info && entries.length === 0 && (
        <p className="text-xs text-faint">none yet — add an endpoint (OpenAI-compatible formats discover their models)</p>
      )}
      {entries.map((entry) => (
        <CustomProviderRow
          key={entry.id}
          entry={entry}
          busy={mutating}
          refreshing={refreshingId === entry.id}
          confirmRemove={confirmRemoveId === entry.id}
          discoverable={isDiscoverable(info, entry.api)}
          onEdit={() => openForm('edit', entry)}
          onRefresh={() => void refresh(entry)}
          onRemoveAsk={() => setConfirmRemoveId(entry.id)}
          onRemoveCancel={() => setConfirmRemoveId(null)}
          onRemove={() => void remove(entry.id)}
        />
      ))}
      {form.mode !== 'closed' && info && (
        <CustomProviderForm
          fields={form.fields}
          onChange={(fields) => setForm((f) => ({ ...f, fields }))}
          apis={info.apis}
          discoverable={formDiscoverable}
          idLocked={form.mode === 'edit'}
          busy={busy}
          error={formError}
          onSubmit={() => void submit()}
          onCancel={() => setForm(closedForm)}
        />
      )}
    </section>
  )
}