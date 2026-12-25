import type { DraftForm } from './custom-provider-utils'

const INPUT_CLASS =
  'w-full rounded-md border border-line bg-base px-2 py-1.5 text-xs text-ink outline-none focus:border-accent/60 disabled:opacity-50'

export function CustomProviderModelFields({
  form,
  busy,
  discoverable,
  onModelChange,
  onModelsChange,
}: {
  form: DraftForm
  busy: boolean
  discoverable: boolean
  onModelChange: (index: number, patch: Partial<DraftForm['models'][number]>) => void
  onModelsChange: (models: DraftForm['models']) => void
}) {
  const addModel = () => onModelsChange([...form.models, { id: '', reasoning: true }])
  const removeModel = (index: number) => onModelsChange(form.models.filter((_, i) => i !== index))

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-mute">Models</span>
        <button
          type="button"
          onClick={addModel}
          disabled={busy}
          className="rounded-md border border-line px-2 py-1 text-xs text-mute hover:text-ink disabled:opacity-50"
        >
          Add model
        </button>
      </div>
      {form.models.length === 0 ? (
        <p className="text-xs text-faint">
          {discoverable
            ? 'models will be discovered automatically on save; you can also add them manually'
            : 'add model IDs manually; this API format does not auto-discover models'}
        </p>
      ) : (
        <div className="space-y-2 rounded-lg border border-line p-2">
          {form.models.map((model, index) => (
            <div key={index} className="flex flex-wrap items-center gap-2">
              <input
                aria-label={`Model ${index + 1} ID`}
                value={model.id}
                onChange={(e) => onModelChange(index, { id: e.target.value })}
                disabled={busy}
                placeholder="model-id"
                className={INPUT_CLASS}
              />
              <input
                aria-label={`Model ${index + 1} display name`}
                value={model.name ?? ''}
                onChange={(e) => onModelChange(index, { name: e.target.value })}
                disabled={busy}
                placeholder="Display name (optional)"
                className={INPUT_CLASS}
              />
              <label className="flex items-center gap-1.5 text-xs text-ink">
                <input
                  type="checkbox"
                  checked={model.reasoning ?? true}
                  onChange={(e) => onModelChange(index, { reasoning: e.target.checked })}
                  disabled={busy}
                />
                Reasoning
              </label>
              <button
                type="button"
                onClick={() => removeModel(index)}
                disabled={busy}
                className="rounded-md border border-line px-2 py-1 text-xs text-danger disabled:opacity-50"
              >
                Remove model
              </button>
            </div>
          ))}
        </div>
      )}
      {discoverable && (
        <p className="text-xs text-faint">Discovery replaces the list when the base URL or API format changes.</p>
      )}
    </div>
  )
}
