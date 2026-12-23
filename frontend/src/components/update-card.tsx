/**
 * Update card (issue #103): the dropdown under the header chip. Shows the
 * latest release tag, release notes, and the two actions — Install
 * (update.install) and Dismiss — plus the "Open release page" affordance
 * (update.open_release). Install/error/in-flight state is LOCAL UI state;
 * availability itself is backend truth in the store's update slice.
 *
 * The shared install actions (Install / Open release page / status lines /
 * install state machine) live in update-actions.tsx (issue #190); this card
 * only adds its Dismiss action to the same row.
 *
 * The install-failure invariant: the backend already opens the release page
 * best-effort on every failure path, so the shared error branch only SURFACES
 * the stage error and keeps the affordance live — it must never open the
 * page itself (no double-open).
 */
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faXmark } from '@fortawesome/free-solid-svg-icons'
import { BackendClient } from '../backend'
import { store, useUIState } from '../store'
import { dismissUpdate } from '../store-update'
import { UpdateActions } from './update-actions'

/** The update card. `onClose` hides it (the chip's toggle / Dismiss). */
export function UpdateCard({ client, onClose }: { client: BackendClient; onClose: () => void }) {
  const update = useUIState((s) => s.update)

  const dismiss = () => {
    dismissUpdate(store)
    onClose()
  }

  return (
    <div
      role="dialog"
      aria-label="Update available"
      className="no-drag absolute right-0 top-full mt-1 z-50 w-80 rounded-lg border border-line bg-surface shadow-2xl p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="font-mono text-xs text-ink">v{update.latestVersion}</div>
        <button
          aria-label="Close update card"
          onClick={onClose}
          className="text-dim hover:text-ink transition-colors"
        >
          <FontAwesomeIcon icon={faXmark} className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed text-mute">
        {update.notes}
      </div>

      <UpdateActions
        client={client}
        statusClassName="mt-2 text-xs"
        rowClassName="mt-3 flex items-center gap-2"
        trailingAction={
          <button
            onClick={dismiss}
            className="ml-auto px-2.5 py-1 rounded-md text-xs text-dim hover:text-ink hover:bg-surface2 transition-colors"
          >
            Dismiss
          </button>
        }
      />
    </div>
  )
}