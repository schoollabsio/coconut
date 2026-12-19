import type { CustomProviderInfo } from '../../protocol'
import { DISCOVERABLE_APIS } from './custom-provider-utils'


/** One listed custom provider: endpoint summary + Edit / Remove / Refresh. */
export function ProviderRow({
  provider,
  busy,
  discovering,
  onEdit,
  onRemove,
  onRefreshModels,
}: {
  provider: CustomProviderInfo
  busy: boolean
  discovering: boolean
  onEdit: () => void
  onRemove: () => void
  onRefreshModels: () => void
}) {
  const buttonClass =
    'rounded-lg border border-line px-2 py-1 text-xs text-mute hover:text-ink hover:bg-surface2 transition-colors disabled:opacity-50'
  return (
    <div className="rounded-xl border border-line bg-base/60 p-3 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-medium text-ink truncate">{provider.name || provider.id}</div>
          <div className="text-xs text-faint font-mono truncate">
            {provider.baseUrl || 'no base URL'} · {provider.api || 'no api'}
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {provider.baseUrl && provider.api && DISCOVERABLE_APIS.has(provider.api) && (
            <button
              onClick={onRefreshModels}
              disabled={busy}
              title="Re-run model discovery"
              className={buttonClass}
            >
              {discovering ? 'discovering…' : 'Refresh models'}
            </button>
          )}
          <button onClick={onEdit} disabled={busy} className={buttonClass}>
            Edit
          </button>
          <button
            onClick={onRemove}
            disabled={busy}
            className="rounded-lg border border-line px-2 py-1 text-xs text-danger hover:bg-surface2 transition-colors disabled:opacity-50"
          >
            Remove
          </button>
        </div>
      </div>
      <div className="text-xs text-faint">
        {provider.models?.length
          ? `${provider.models.length} models`
          : 'no models yet — run discovery or add them in Advanced'}
      </div>
    </div>
  )
}
