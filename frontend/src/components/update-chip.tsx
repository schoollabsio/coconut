/**
 * The header update chip (issue #103): the stamped version badge next to the
 * gear. At rest it is a quiet dim badge with no click behavior; when the
 * backend slice says an update is available and the user has not dismissed
 * that tag, it becomes an update badge (`v{current} → v{latest}` with a
 * pulsing dot) that opens the update card. Dismissal is version-scoped local
 * state — a strictly newer tag re-shows it (store-update.shouldShowUpdate).
 */
import { useState } from 'react'
import { BackendClient } from '../backend'
import { useUIState } from '../store'
import { shouldShowUpdate } from '../store-update'
import { UpdateCard } from './update-card'

export function UpdateChip({ client }: { client: BackendClient }) {
  const version = useUIState((s) => s.version)
  const update = useUIState((s) => s.update)
  const dismissed = useUIState((s) => s.dismissedUpdateKey)
  const [open, setOpen] = useState(false)

  const showUpdate = shouldShowUpdate(update, dismissed)

  if (!showUpdate) {
    // At rest: dim version badge, no affordance — keeps the header quiet.
    return (
      <span
        data-testid="update-chip"
        title="no update available"
        className="no-drag shrink-0 px-1.5 py-0.5 font-mono text-[10px] text-dim select-none"
      >
        v{version}
      </span>
    )
  }

  return (
    <div className="relative shrink-0">
      <button
        data-testid="update-chip"
        aria-label="Update available"
        title={`${update.latestVersion} — release notes available`}
        onClick={() => setOpen((o) => !o)}
        className="no-drag flex items-center gap-1.5 rounded-md px-1.5 py-0.5 font-mono text-[10px] text-ink hover:bg-surface2 transition-colors"
      >
        <span className="relative flex h-1.5 w-1.5" aria-hidden="true">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-accent opacity-75" />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-accent" />
        </span>
        v{version} → v{update.latestVersion}
      </button>
      {open && <UpdateCard client={client} onClose={() => setOpen(false)} />}
    </div>
  )
}