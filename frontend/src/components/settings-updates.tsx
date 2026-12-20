import { useState } from 'react'
import type { BackendClient } from '../backend'
import { Cmd, type UpdateCheckResult, type UpdateInstallResult } from '../protocol'
import { store, useUIState } from '../store'

/**
 * Settings → Updates panel (issue #103). The ONLY force-refresh surface:
 * the chip/card never auto-refresh; this panel's Check button always sends
 * `{ bypassCache: true }`, plus the bootstrap hook's single cached
 * fire-and-forget call at boot.
 *
 * States (all from the backend-derived update slice; install/check/error/
 * in-flight state is local UI state in the panel):
 *   available            — v{latest} + "Available — ready to install" +
 *                          Check / Install / Open release page.
 *   error (update.error) — the error code inline + an ENABLED Check button
 *                          (user-initiated retry; no auto-retry anywhere).
 *   quiet                — "You're up to date." + Check (disabled while a
 *                          check is in flight).
 */
export function SettingsUpdatesPanel({ client }: { client: BackendClient }) {
  const version = useUIState((s) => s.version)
  const update = useUIState((s) => s.update)
  const [checking, setChecking] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [installError, setInstallError] = useState<string | null>(null)

  const latest = update.latestVersion ?? ''

  /** Force-refresh check — always explicit, always bypassCache. The result
   *  goes through the shared wholesale-replace helper. */
  const check = async () => {
    setChecking(true)
    try {
      const resp = await client.command<UpdateCheckResult>(Cmd.UpdateCheck, { bypassCache: true })
      if (resp.ok && resp.payload) store.applyUpdateResult(resp.payload)
    } catch {
      /* the slice keeps its last backend truth; Check stays available */
    } finally {
      setChecking(false)
    }
  }

  const install = async () => {
    setInstalling(true)
    setInstallError(null)
    try {
      const resp = await client.command<UpdateInstallResult>(Cmd.UpdateInstall, {})
      if (resp.ok && resp.payload?.started) {
        setRestarting(true) // the engine quits shortly after the response
        return
      }
      const code = resp.error?.code ?? 'install_failed'
      setInstallError(resp.error?.message ? `${code}: ${resp.error.message}` : code)
    } catch (err) {
      setInstallError(`install_failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setInstalling(false)
    }
  }

  const openRelease = () => {
    void client.command(Cmd.UpdateOpenRelease, {})
  }

  const checkBtn = (
    <button
      onClick={() => void check()}
      disabled={checking}
      className="px-2.5 py-1 rounded-lg text-xs bg-surface2 text-mute hover:text-ink transition-colors disabled:opacity-50"
    >
      {checking ? 'Checking…' : 'Check for updates'}
    </button>
  )

  return (
    <div className="p-4 flex flex-col gap-3 text-sm">
      <div className="text-xs font-mono uppercase tracking-wider text-faint">updates</div>

      <div className="text-mute text-xs">
        Version <span className="font-mono text-ink">{version}</span>
      </div>

      {restarting ? (
        <div className="text-xs text-mute" role="status">
          Restarting…
        </div>
      ) : update.available ? (
        <div className="flex flex-col gap-2">
          <div className="text-xs text-mute">
            <span className="font-mono text-ink">{latest ? `v${latest}` : 'new version'}</span>
            {' — '}Available — ready to install
          </div>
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
            {checkBtn}
          </div>
        </div>
      ) : update.error ? (
        <div className="flex flex-col gap-2 items-start">
          <div className="text-xs text-danger break-words" role="alert">
            Update check failed: {update.error}
          </div>
          {checkBtn}
        </div>
      ) : (
        <div className="flex flex-col gap-2 items-start">
          <div className="text-xs text-mute">You're up to date.</div>
          {checkBtn}
        </div>
      )}
    </div>
  )
}