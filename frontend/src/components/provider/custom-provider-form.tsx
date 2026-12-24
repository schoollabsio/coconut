/**
 * The custom-provider add/edit form (issue #105). Presentation only — all
 * validation and persistence lives in `custom-provider-utils.ts` and the
 * section component.
 */
import { DISCOVERABLE_APIS, type DraftForm } from './custom-provider-utils'
import { CustomProviderModelFields } from './custom-provider-model-fields'

const INPUT_CLASS =
  'w-full rounded-lg border border-line bg-base px-3 py-2 text-xs text-ink outline-none focus:border-accent/60 disabled:opacity-50'

export function ProviderForm({
  form,
  apis,
  busy,
  error,
  onChange,
  onCancel,
  onSave,
}: {
  form: DraftForm
  apis: string[]
  busy: boolean
  error: string | null
  onChange: (patch: Partial<DraftForm>) => void
  onCancel: () => void
  onSave: () => void
}) {
  const discoverable = DISCOVERABLE_APIS.has(form.api)
  const updateModel = (index: number, patch: Partial<(typeof form.models)[number]>) => {
    onChange({ models: form.models.map((model, i) => (i === index ? { ...model, ...patch } : model)) })
  }
  const updateModels = (models: DraftForm['models']) => onChange({ models })
  return (
    <div className="rounded-xl border border-line bg-base/60 p-3 space-y-2.5">
      <div className="grid grid-cols-2 gap-2.5">
        <label className="space-y-1">
          <span className="text-xs text-mute">Provider id</span>
          <input
            value={form.id}
            onChange={(e) => onChange({ id: e.target.value })}
            disabled={busy || form.editingId !== null}
            placeholder="myproxy"
            className={INPUT_CLASS}
          />
        </label>
        <label className="space-y-1">
          <span className="text-xs text-mute">Display name (optional)</span>
          <input
            value={form.name}
            onChange={(e) => onChange({ name: e.target.value })}
            disabled={busy}
            placeholder="My proxy"
            className={INPUT_CLASS}
          />
        </label>
      </div>
      <label className="block space-y-1">
        <span className="text-xs text-mute">Base URL</span>
        <input
          value={form.baseUrl}
          onChange={(e) => onChange({ baseUrl: e.target.value })}
          disabled={busy}
          placeholder="https://proxy.example.com/v1"
          className={INPUT_CLASS}
        />
      </label>
      <label className="block space-y-1">
        <span className="text-xs text-mute">API format</span>
        <select
          value={form.api}
          onChange={(e) => onChange({ api: e.target.value })}
          disabled={busy}
          className={INPUT_CLASS}
        >
          {apis.map((a) => (
            <option key={a} value={a}>
              {a}
              {DISCOVERABLE_APIS.has(a) ? '  (auto-discovers models)' : ''}
            </option>
          ))}
        </select>
      </label>
      <label className="block space-y-1">
        <span className="text-xs text-mute">API token (optional — some endpoints need no auth)</span>
        <input
          type="password"
          value={form.apiKey}
          onChange={(e) => onChange({ apiKey: e.target.value })}
          disabled={busy}
          placeholder="sk-…"
          className={INPUT_CLASS}
        />
      </label>
      {form.hasApiKey && (
        <label className="flex items-center gap-2 text-xs text-mute">
          <input
            type="checkbox"
            checked={form.clearApiKey}
            onChange={(e) => onChange({ clearApiKey: e.target.checked })}
            disabled={busy}
          />
          Remove saved token
        </label>
      )}
      <label className="block space-y-1">
        <span className="text-xs text-mute">Extra headers (optional, one “Key: value” per line)</span>
        <textarea
          value={form.headersText}
          onChange={(e) => onChange({ headersText: e.target.value })}
          disabled={busy}
          rows={2}
          placeholder={'X-Tenant: blue'}
          className={INPUT_CLASS}
        />
      </label>
      <CustomProviderModelFields
        form={form}
        busy={busy}
        discoverable={discoverable}
        onModelChange={updateModel}
        onModelsChange={updateModels}
      />
      {error && <div className="text-xs text-danger">{error}</div>}
      <div className="flex justify-end gap-2">
        <button
          onClick={onCancel}
          disabled={busy}
          className="rounded-lg border border-line px-3 py-1.5 text-xs text-mute hover:text-ink hover:bg-surface2 transition-colors disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          onClick={onSave}
          disabled={busy}
          className="rounded-lg bg-accent px-3 py-1.5 text-xs text-onaccent hover:bg-accenthover transition-colors disabled:opacity-50"
        >
          {busy ? 'Saving…' : form.editingId ? 'Save changes' : 'Add provider'}
        </button>
      </div>
    </div>
  )
}
