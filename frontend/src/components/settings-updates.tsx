/**
 * Settings → Updates panel (issue #103): the stamped version plus the
 * update status and actions. This is the ONLY force-refresh path in the app
 * — "Check for updates" sends update.check { bypassCache: true }; the chip
 * and card never auto-refresh, and the bootstrap hook's single fire-and-forget
 * check is cache-first by design. Install/error/in-flight state is local UI
 * state here (shared install machine in update-card.tsx).
 */
import { useState } from 'react'
import { BackendClient } from '../backend'
import { Cmd } from '../protocol'
import type { UpdateCheckResult } from '../protocol'
import { store, useUIState } from '../store'
import { applyUpdateResult } from '../store-update'
import { useUpdateInstall } from './update-card'

export function UpdatesPanel({ client }: { client: BackendClient }) {
  const version = useUIState((s) => s.version)
  const update = useUIState((s) => s.update)
  const [checking, setChecking] = useState(false)
  const { install, startInstall } = useUpdateInstall(client)

  /** Explicit force-refresh: bypassCache forces a fresh fetch of
   *  releases/latest. The response replaces the slice wholesale. */
  const checkForUpdates = () => {
    setChecking(true)
    void client
      .command<UpdateCheckResult>(Cmd.UpdateCheck, { bypassCache: true })
      .then((resp) => {
        if (resp.ok && resp.payload) applyUpdateResult(store, resp.payload)
      })
      .catch(() => {
        // Leave the slice as-is; the user can retry (button re-enables).
      })
      .finally(() => setChecking(false))
  }

  const openRelease = () => {
    void client.command(Cmd.UpdateOpenRelease, {}).catch(() => {})
  }

  const checkButton = (
    <button
      onClick={checkForUpdates}
      disabled={checking}
      className="px-2.5 py-1 rounded-md text-xs text-mute hover:text-ink hover:bg-surface2 border border-line transition-colors disabled:opacity-50"
    >
      {checking ? 'Checking…' : 'Check for updates'}
    </button>
  )

  const installBusy = install.phase === 'installing' || install.phase === 'started'

  return (
    <div className="p-4 text-xs">
      <div className="text-sm text-ink font-medium">Updates</div>
      <div className="mt-1.5 text-mute">
        Version <span className="font-mono text-ink">v{version}</span>
      </div>

      {update.available ? (
        <div className="mt-3 flex flex-col gap-2">
          <div className="text-mute">
            <span className="font-mono text-ink">v{update.latestVersion}</span> — Available — ready to install
          </div>
          {install.phase === 'error' && (
            <div className="text-danger break-words">{install.message}</div>
          )}
          {install.phase === 'started' && <div className="text-mute">Restarting…</div>}
          <div className="flex items-center gap-2">
            {checkButton}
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
          </div>
        </div>
      ) : update.error ? (
        // A failed check (check_failed etc. — code surfaced verbatim from
        // the backend): inline error line + an enabled, user-initiated retry.
        <div className="mt-3 flex flex-col gap-2">
          <div className="text-danger break-words">{update.error}</div>
          {checkButton}
        </div>
      ) : (
        <div className="mt-3 flex flex-col gap-2">
          <div className="text-mute">You&apos;re up to date.</div>
          {checkButton}
        </div>
      )}
    </div>
  )
}