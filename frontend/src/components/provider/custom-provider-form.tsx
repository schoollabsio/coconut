import { type ProviderFormFields } from './custom-provider-fields'
import { Spinner } from './pieces'

/**
 * The add/edit form for a custom provider. Presentation + field state only —
 * validation and the discovery/save round trips live in custom-provider-actions.ts and custom-provider-fields.ts
 * and the list component. `discoverable` (the chosen api auto-discovers
 * models) swaps the manual models textarea for a discovery hint.
 */
export function CustomProviderForm({
  fields,
  onChange,
  apis,
  discoverable,
  idLocked,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  fields: ProviderFormFields
  onChange: (fields: ProviderFormFields) => void
  apis: string[]
  discoverable: boolean
  /** Edit mode: the id keys the providers: entry, so it is fixed. */
  idLocked: boolean
  busy: boolean
  error: string | null
  onSubmit: () => void
  onCancel: () => void
}) {
  const set = (patch: Partial<ProviderFormFields>) => onChange({ ...fields, ...patch })
  const input =
    'w-full rounded-lg border border-line bg-base px-3 py-2 text-xs text-ink outline-none focus:border-accent/60 disabled:opacity-50'
  const label = 'text-xs font-mono uppercase tracking-wider text-faint'

  return (
    <form
      className="rounded-xl border border-line bg-base/60 p-4 space-y-3"
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit()
      }}
    >
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <div className={label}>Provider id</div>
          <input
            className={input}
            value={fields.id}
            onChange={(e) => set({ id: e.target.value })}
            placeholder="my-proxy"
            disabled={busy || idLocked}
          />
        </div>
        <div className="space-y-1">
          <div className={label}>Display name (optional)</div>
          <input
            className={input}
            value={fields.name}
            onChange={(e) => set({ name: e.target.value })}
            placeholder="My Proxy"
            disabled={busy}
          />
        </div>
      </div>
      <div className="space-y-1">
        <div className={label}>Base URL</div>
        <input
          className={input}
          value={fields.baseUrl}
          onChange={(e) => set({ baseUrl: e.target.value })}
          placeholder="https://api.example.com/v1"
          disabled={busy}
        />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <div className={label}>API format</div>
          <select className={input} value={fields.api} onChange={(e) => set({ api: e.target.value })} disabled={busy}>
            <option value="">choose…</option>
            {apis.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <div className={label}>API token (optional)</div>
          <input
            className={input}
            type="password"
            value={fields.apiKey}
            onChange={(e) => set({ apiKey: e.target.value })}
            placeholder="sk-… (stored in models.json)"
            disabled={busy}
          />
        </div>
      </div>
      <div className="space-y-1">
        <div className={label}>Extra headers (optional, "Key: value" per line)</div>
        <textarea
          className={`${input} font-mono`}
          rows={2}
          value={fields.headersText}
          onChange={(e) => set({ headersText: e.target.value })}
          placeholder={'X-Tenant: blue'}
          disabled={busy}
        />
      </div>
      {discoverable ? (
        <p className="text-xs text-faint">
          models are discovered automatically from this endpoint ({'GET {baseUrl}/models'})
        </p>
      ) : (
        <div className="space-y-1">
          <div className={label}>Models (one id per line)</div>
          <textarea
            className={`${input} font-mono`}
            rows={3}
            value={fields.modelsText}
            onChange={(e) => set({ modelsText: e.target.value })}
            placeholder={'my-model\nother-model'}
            disabled={busy}
          />
          <p className="text-xs text-faint">this API format has no automatic discovery — list its models by hand</p>
        </div>
      )}
      {error && <p className="text-xs text-danger">{error}</p>}
      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={busy}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-accent hover:bg-accenthover text-onaccent transition-colors disabled:opacity-50"
        >
          {busy && <Spinner />}
          {busy ? 'Saving…' : 'Save provider'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="px-3 py-1.5 rounded-lg text-xs text-mute hover:text-ink transition-colors disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
    </form>
  )
}