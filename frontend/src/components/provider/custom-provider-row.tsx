import type { CustomProviderInfo } from '../../protocol'
import { ProviderRowActions } from './provider-row-actions'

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
  return (
    <div className="rounded-xl border border-line bg-base/60 p-3 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-medium text-ink truncate">{provider.name || provider.id}</div>
          <div className="text-xs text-faint font-mono truncate">
            {provider.baseUrl || 'no base URL'} · {provider.api || 'no api'}
          </div>
        </div>
        <ProviderRowActions
          provider={provider}
          busy={busy}
          discovering={discovering}
          onEdit={onEdit}
          onRemove={onRemove}
          onRefreshModels={onRefreshModels}
        />
      </div>
      <div className="text-xs text-faint">
        {provider.models?.length ? `${provider.models.length} models` : 'no models yet — run discovery'}
        {provider.hasApiKey ? ' · token saved' : ''}
        {provider.protectedHeaders?.length ? ` · ${provider.protectedHeaders.length} protected header(s)` : ''}
      </div>
    </div>
  )
}
