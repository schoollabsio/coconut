import {
  BUTTON_CLASS,
  DANGER_BUTTON_CLASS,
  DISCOVERABLE_APIS,
  type ProviderRowProps,
} from './custom-provider-utils'

export function ProviderRowActions({ provider, busy, discovering, onEdit, onRemove, onRefreshModels }: ProviderRowProps) {
  return (
    <div className="flex items-center gap-1.5 shrink-0">
      {provider.baseUrl && provider.api && DISCOVERABLE_APIS.has(provider.api) ? (
        <button
          onClick={onRefreshModels}
          disabled={busy}
          title="Re-run model discovery"
          className={BUTTON_CLASS}
        >
          {discovering ? 'discovering…' : 'Refresh models'}
        </button>
      ) : null}
      <button onClick={onEdit} disabled={busy} className={BUTTON_CLASS}>
        Edit
      </button>
      <button onClick={onRemove} disabled={busy} className={DANGER_BUTTON_CLASS}>
        Remove
      </button>
    </div>
  )
}
