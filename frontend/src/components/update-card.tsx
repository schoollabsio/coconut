/**
 * Update card (issue #103): the dropdown under the header chip. Shows the
 * latest release tag, release notes, and the two actions — Install
 * (update.install) and Dismiss — plus the "Open release page" affordance
 * (update.open_release). Install/error/in-flight state is LOCAL UI state;
 * availability itself is backend truth in the store's update slice.
 *
 * The install-failure invariant: the backend already opens the release page
 * best-effort on every failure path, so the error branch here only SURFACES
 * the stage error and keeps the affordance live — it must never open the
 * page itself (no double-open).
 */
import { useCallback, useState } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faXmark } from '@fortawesome/free-solid-svg-icons'
import { BackendClient } from '../backend'
import { Cmd } from '../protocol'
import type { UpdateInstallResult } from '../protocol'
import { store, useUIState } from '../store'
import { dismissUpdate } from '../store-update'

/** Local install flow state for one card/panel (not backend state). */
export interface UpdateInstallUi {
  phase: 'idle' | 'installing' | 'started' | 'error'
  /** Verbatim backend failure (envelope code + message) in the error phase. */
  message?: string
}

/**
 * The install button's state machine, shared by the card and the settings
 * Updates panel: fire update.install (empty payload); `started: true` means
 * the engine spawned the swap helper and is quitting ("Restarting…"); every
 * failure is an in-envelope error surfaced verbatim (stage codes are pinned
 * by #102 — download_failed, verification_failed, …).
 */
export function useUpdateInstall(client: Pick<BackendClient, 'command'>) {
  const [install, setInstall] = useState<UpdateInstallUi>({ phase: 'idle' })

  const startInstall = useCallback(() => {
    setInstall({ phase: 'installing' })
    void client
      .command<UpdateInstallResult>(Cmd.UpdateInstall, {})
      .then((resp) => {
        if (resp.ok && resp.payload?.started) {
          setInstall({ phase: 'started' })
          return
        }
        // Envelope error: show the stage code verbatim; the release-page
        // affordance stays live (the backend already opened it best-effort).
        setInstall({
          phase: 'error',
          message: resp.error ? `${resp.error.code}: ${resp.error.message}` : 'install failed',
        })
      })
      .catch((err) => setInstall({ phase: 'error', message: String(err) }))
  }, [client])

  return { install, startInstall }
}

/** The update card. `onClose` hides it (the chip's toggle / Dismiss). */
export function UpdateCard({ client, onClose }: { client: BackendClient; onClose: () => void }) {
  const update = useUIState((s) => s.update)
  const { install, startInstall } = useUpdateInstall(client)

  const openRelease = () => {
    // Explicit, user-initiated open. The engine caches + opens the URL; a
    // missing/corrupt cache responds with an in-envelope error and never
    // opens the page (pinned by #102). Nothing here double-opens anything.
    void client.command(Cmd.UpdateOpenRelease, {}).catch(() => {})
  }

  const dismiss = () => {
    dismissUpdate(store)
    onClose()
  }

  const installBusy = install.phase === 'installing' || install.phase === 'started'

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

      {install.phase === 'error' && (
        <div className="mt-2 text-xs text-danger break-words">{install.message}</div>
      )}
      {install.phase === 'started' && (
        <div className="mt-2 text-xs text-mute">Restarting…</div>
      )}

      <div className="mt-3 flex items-center gap-2">
        <button
          onClick={startInstall}
          disabled={installBusy}
          className="px-2.5 py-1 rounded-md text-xs bg-accent hover:bg-accenthover text-onaccent transition-colors disabled:opacity-50"
        >
          {install.phase === 'installing' ? 'Installing…' : 'Install'}
        </button>
        <button
          onClick={openRelease}
          className="px-2.5 py-1 rounded-md text-xs text-mute hover:text-ink hover:bg-surface2 transition-colors"
        >
          Open release page
        </button>
        <button
          onClick={dismiss}
          className="ml-auto px-2.5 py-1 rounded-md text-xs text-dim hover:text-ink hover:bg-surface2 transition-colors"
        >
          Dismiss
        </button>
      </div>
    </div>
  )
}