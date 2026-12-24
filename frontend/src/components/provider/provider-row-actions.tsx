import type { CustomProviderInfo } from '../../protocol'
import { DISCOVERABLE_APIS } from './custom-provider-utils'

const BUTTON_CLASS =
  'rounded-lg border border-line px-2 py-1 text-xs text-mute hover:text-ink hover:bg-surface2 transition-colors disabled:opacity-50'

export function ProviderRowActions({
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
      <button
        onClick={onRemove}
        disabled={busy}
        className="rounded-lg border border-line px-2 py-1 text-xs text-danger hover:bg-surface2 transition-colors disabled:opacity-50"
      >
        Remove
      </button>
    </div>
  )
}
