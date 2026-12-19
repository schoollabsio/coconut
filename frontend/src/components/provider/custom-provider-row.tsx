import type { CustomProviderDraft } from '../../yaml-patch'
import { customProviderRowText } from './custom-provider-fields'

const smallBtn = 'px-2 py-1 rounded-md text-xs text-mute hover:text-ink hover:bg-surface2 transition-colors disabled:opacity-50'

/** One row of the Custom providers list: identity, endpoint summary, and the
 *  Edit / Refresh models / Remove actions. "Remove" arms an inline confirm —
 *  removal is a settings.save, so it must be deliberate. */
export function CustomProviderRow({
  entry,
  busy,
  refreshing,
  confirmRemove,
  discoverable,
  onEdit,
  onRefresh,
  onRemoveAsk,
  onRemoveCancel,
  onRemove,
}: {
  entry: CustomProviderDraft
  busy: boolean
  refreshing: boolean
  confirmRemove: boolean
  discoverable: boolean
  onEdit: () => void
  onRefresh: () => void
  onRemoveAsk: () => void
  onRemoveCancel: () => void
  onRemove: () => void
}) {
  const { title, summary, warn } = customProviderRowText(entry, discoverable)
  return (
    <div className="rounded-lg border border-line bg-base/40 px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs text-ink truncate">{title}</div>
          <div className="text-xs text-faint font-mono truncate">{summary}</div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button onClick={onEdit} disabled={busy} className={smallBtn}>
            Edit
          </button>
          {discoverable && (
            <button onClick={onRefresh} disabled={busy || refreshing} className={smallBtn}>
              {refreshing ? 'Discovering…' : 'Refresh models'}
            </button>
          )}
          <button onClick={onRemoveAsk} disabled={busy} className={smallBtn}>
            Remove
          </button>
        </div>
      </div>
      {warn && <div className="mt-1 text-xs text-warn">{warn}</div>}
      {confirmRemove && (
        <div className="mt-1.5 flex items-center gap-2 text-xs">
          <span className="text-mute">Remove {entry.id}?</span>
          <button onClick={onRemove} className="text-danger hover:underline">
            Remove
          </button>
          <button onClick={onRemoveCancel} className={smallBtn}>
            Cancel
          </button>
        </div>
      )}
    </div>
  )
}