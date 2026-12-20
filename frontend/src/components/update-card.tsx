import { useState } from 'react'
import type { BackendClient } from '../backend'
import { Cmd, type UpdateInstallResult } from '../protocol'
import { store, useUIState } from '../store'
import { dismissUpdate } from '../store-update'

/**
 * Update card (issue #103) — the dropdown under the header chip, opened only
 * when an update is available and not dismissed. Shows the latest version,
 * the (scrollable) release notes, and the three pinned actions:
 *
 *   Install          — Cmd.UpdateInstall {}. started:true → the engine quits
 *                      shortly after the response: render "Restarting…".
 *                      ok:false → surface the in-envelope error (code = the
 *                      failure stage) and keep the release-page affordance
 *                      live. The backend ALREADY opened the release page on
 *                      every install failure (universal fallback) — this
 *                      component must never re-open it (no double-open).
 *   Open release page — Cmd.UpdateOpenRelease {} (cached URL; the response
 *                      carries no data by contract).
 *   Dismiss          — marks the current latestVersion dismissed (version-
 *                      scoped, localStorage); hides the card and the chip.
 *
 * Install/error/in-flight state is local UI state (not backend state).
 */
export function UpdateCard({ client, onDismissed }: { client: BackendClient; onDismissed?: () => void }) {
  const update = useUIState((s) => s.update)
  const [installing, setInstalling] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [installError, setInstallError] = useState<string | null>(null)

  const latest = update.latestVersion ?? ''
  const notes = update.notes ?? ''

  const install = async () => {
    setInstalling(true)
    setInstallError(null)
    try {
      const resp = await client.command<UpdateInstallResult>(Cmd.UpdateInstall, {})
      if (resp.ok && resp.payload?.started) {
        // The engine spawns the detached helper and quits after the response.
        setRestarting(true)
        return
      }
      setInstallError(describeInstallFailure(resp))
    } catch (err) {
      setInstallError(`install_failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setInstalling(false)
    }
  }

  const openRelease = () => {
    // Response carries no data by contract; failures are in-envelope and
    // best-effort (a missing cache simply opens nothing).
    void client.command(Cmd.UpdateOpenRelease, {})
  }

  return (
    <div
      role="dialog"
      aria-label="Update available"
      className="no-drag absolute right-0 top-full mt-1 z-50 w-80 rounded-xl border border-line bg-surface shadow-2xl p-3 flex flex-col gap-2"
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-mute">Update available</span>
        <span className="font-mono text-sm text-ink">{latest ? `v${latest}` : 'new version'}</span>
      </div>

      {notes ? (
        <div className="text-xs text-mute whitespace-pre-wrap overflow-y-auto max-h-40 border border-line/60 rounded-lg bg-base/40 px-2 py-1.5">
          {notes}
        </div>
      ) : (
        <div className="text-xs text-faint">No release notes.</div>
      )}

      {restarting ? (
        <div className="text-xs text-mute px-1 py-1" role="status">
          Restarting…
        </div>
      ) : (
        <>
          {installError && (
            <div className="text-xs text-danger break-words" role="alert">
              {installError}
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => void install()}
              disabled={installing}
              className="px-2.5 py-1 rounded-lg text-xs bg-accent hover:bg-accenthover text-onaccent transition-colors disabled:opacity-50"
            >
              {installing ? 'Installing…' : 'Install update'}
            </button>
            <button
              onClick={openRelease}
              className="px-2.5 py-1 rounded-lg text-xs text-mute hover:text-ink hover:bg-surface2 transition-colors"
            >
              Open release page
            </button>
            <button
              onClick={() => {
                dismissUpdate(store)
                onDismissed?.()
              }}
              className="ml-auto px-2.5 py-1 rounded-lg text-xs text-dim hover:text-ink hover:bg-surface2 transition-colors"
            >
              Dismiss
            </button>
          </div>
        </>
      )}
    </div>
  )
}

/** The install-failure line: the in-envelope error code IS the stage
 *  (download_failed / verification_failed / extraction_failed / …). */
function describeInstallFailure(resp: { ok: boolean; error?: { code?: string; message?: string } }): string {
  const code = resp.error?.code ?? 'install_failed'
  const message = resp.error?.message
  return message ? `${code}: ${message}` : code
}