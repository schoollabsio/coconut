import type { ReactNode } from 'react'
import type { AuthProviderStatus } from '../../protocol'
import type { CustomProviderDraft } from '../../yaml-patch'
import { customProviderCardText } from './custom-provider-fields'
import { StatusChip } from './pieces'

/**
 * The selected provider's card block (issue #105). Custom providers have no
 * credential-store flow: their card reports the endpoint from settings.yaml
 * and offers Edit, which opens the Custom providers editor below. Built-in
 * providers render the passed-in credential/flow cards unchanged.
 */
export function SelectedProviderCards({
  selected,
  custom,
  entry,
  onEditCustom,
  builtIn,
}: {
  selected: AuthProviderStatus
  custom: boolean
  entry: CustomProviderDraft | undefined
  onEditCustom: () => void
  /** The built-in credential (+ login flow) cards. */
  builtIn: ReactNode
}) {
  if (custom) return <CustomProviderCard entry={entry} selected={selected} onEdit={onEditCustom} />
  return <>{builtIn}</>
}

function CustomProviderCard({
  entry,
  selected,
  onEdit,
}: {
  entry: CustomProviderDraft | undefined
  selected: AuthProviderStatus
  onEdit: () => void
}) {
  const { label, summary } = customProviderCardText(entry, selected)
  return (
    <section className="rounded-xl border border-line bg-base/60 p-4 space-y-2">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs font-medium text-ink truncate">{label}</span>
          <StatusChip p={selected} />
        </div>
        <button
          onClick={onEdit}
          className="px-2 py-1 rounded-md text-xs text-mute hover:text-ink hover:bg-surface2 transition-colors"
        >
          Edit
        </button>
      </div>
      <p className="text-xs font-mono text-faint truncate">{summary}</p>
      <p className="text-sm text-mute">custom endpoint — managed under Custom providers below</p>
    </section>
  )
}