/**
 * Shared update install actions (issue #190): the install button
 * (update.install) with its `Installing…`/`Install` label swap and
 * busy-disable, the "Open release page" affordance (update.open_release),
 * and the error / "Restarting…" status lines — extracted verbatim from the
 * header update card (update-card.tsx) and the Settings → Updates panel
 * (settings-updates.tsx), which had copy-pasted the same render half.
 *
 * Each surface keeps its own unique action in the same flex row via the
 * injection props: the card passes Dismiss as the trailing action (right
 * edge, `ml-auto`), the panel passes Check-for-updates as the leading
 * action. The state/store logic of those caller-specific buttons stays in
 * the callers. The status-line and row class names are caller-owned props
 * so each surface keeps its deliberate layout (the card's `mt-2 text-xs`
 * status lines + `mt-3` row vs the panel's bare lines inside its
 * `flex flex-col gap-2` wrapper).
 *
 * The install-failure invariant: the backend already opens the release page
 * best-effort on every failure path, so the error branch here only SURFACES
 * the stage error and keeps the affordance live — it must never open the
 * page itself (no double-open).
 */
import { useCallback, useState } from 'react'
import type { ReactNode } from 'react'
import { BackendClient } from '../backend'
import { Cmd } from '../protocol'
import type { UpdateInstallResult } from '../protocol'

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

export interface UpdateActionsProps {
  client: BackendClient
  /**
   * Leading classes for the status lines (error / "Restarting…") — the card
   * passes `mt-2 text-xs`; the panel passes nothing (bare lines inside its
   * `flex flex-col gap-2` wrapper). The caller-owned spacing is deliberate.
   */
  statusClassName?: string
  /** Full class list of the button row — the card passes `mt-3 flex
   *  items-center gap-2`; the panel passes `flex items-center gap-2`. */
  rowClassName: string
  /** Caller-specific button rendered BEFORE Install (panel: Check for updates). */
  leadingAction?: ReactNode
  /** Caller-specific button rendered AFTER "Open release page" (card: Dismiss, `ml-auto`). */
  trailingAction?: ReactNode
}

/** The Install + Open release page actions with their status lines. */
export function UpdateActions({
  client,
  statusClassName = '',
  rowClassName,
  leadingAction,
  trailingAction,
}: UpdateActionsProps) {
  const { install, startInstall } = useUpdateInstall(client)

  const openRelease = () => {
    // Explicit, user-initiated open. The engine caches + opens the URL; a
    // missing/corrupt cache responds with an in-envelope error and never
    // opens the page (pinned by #102). Nothing here double-opens anything.
    void client.command(Cmd.UpdateOpenRelease, {}).catch(() => {})
  }

  const installBusy = install.phase === 'installing' || install.phase === 'started'

  return (
    <>
      {install.phase === 'error' && (
        <div className={`${statusClassName} text-danger break-words`.trim()}>{install.message}</div>
      )}
      {install.phase === 'started' && (
        <div className={`${statusClassName} text-mute`.trim()}>Restarting…</div>
      )}

      <div className={rowClassName}>
        {leadingAction}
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
        {trailingAction}
      </div>
    </>
  )
}