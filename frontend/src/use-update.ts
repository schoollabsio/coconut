/**
 * The update bootstrap hook (issue #103): runs once in App.tsx alongside
 * session.restore + snapshot. Fetches the stamped `app.version` ONCE and
 * caches it into the store, then fires a single fire-and-forget
 * `update.check` right after the snapshot lands (NO bypassCache — the
 * engine's 24h cache is a perfectly good answer). Never blocks boot: a hung
 * or failed check cannot wedge the UI, and there is no auto-retry (the
 * settings panel's explicit force-refresh is the retry path).
 */
import { useEffect, useRef } from 'react'
import type { BackendClient } from './backend'
import { Cmd } from './protocol'
import type { AppVersionPayload, CommandResponse, UpdateCheckResult } from './protocol'
import { store } from './store'
import { applyUpdateResult, type UpdateTarget } from './store-update'

/** The minimal command transport the bootstrap needs (BackendClient
 *  satisfies it structurally — kept narrow so tests can stub it). */
export interface UpdateCommandClient {
  command<T = unknown>(name: string, payload?: unknown): Promise<CommandResponse<T>>
}

/** Where the bootstrap records what it learned: the store itself (it
 *  satisfies UpdateTarget — set + state; the same wholesale-replace helper
 *  the update.available event handler uses). */
export type UpdateBootTarget = UpdateTarget

/** Fetch the stamped version ONCE and cache it (manager-level, like the
 *  workspace — snapshotPatch never touches `version`). Rejection-safe: a
 *  failed lookup just leaves the resting 'dev' stamp. */
export async function fetchAppVersion(client: UpdateCommandClient, target: UpdateBootTarget): Promise<void> {
  try {
    const resp = await client.command<AppVersionPayload>(Cmd.AppVersion, {})
    if (resp.ok && resp.payload?.version) target.set({ version: resp.payload.version })
  } catch {
    // Boot must never fail over a version lookup.
  }
}

/** One fire-and-forget update.check (no bypassCache). The response is
 *  applied via the shared wholesale-replace helper; a rejection or an
 *  error envelope is silent by design (the UI's retry path is the settings
 *  panel's explicit force check — never an auto-retry). */
export async function runUpdateCheck(client: UpdateCommandClient, target: UpdateBootTarget): Promise<void> {
  try {
    const resp = await client.command<UpdateCheckResult>(Cmd.UpdateCheck, {})
    if (resp.ok && resp.payload) applyUpdateResult(target, resp.payload)
  } catch {
    // Silent by design: no retry, no toast — the backend owns the failure.
  }
}

/**
 * Boot-time update wiring, called once from App. One-shot guards are refs:
 * they survive React StrictMode's simulated remount (same fiber), so a dev
 * double-mount still fires each command exactly once, while a real
 * remount-with-new-fiber starts clean. The check waits for the snapshot
 * (store.connected) so its response never races the snapshot's wholesale
 * update slice.
 */
export function useUpdate(client: Pick<BackendClient, 'command'>) {
  const versionFetched = useRef(false)
  const checkFired = useRef(false)

  useEffect(() => {
    let cancelled = false

    if (!versionFetched.current) {
      versionFetched.current = true
      void fetchAppVersion(client, store)
    }

    const fire = () => {
      if (checkFired.current || cancelled || !store.state.connected) return
      checkFired.current = true
      unsub()
      void runUpdateCheck(client, store)
    }
    const unsub = store.subscribe(fire)
    fire() // snapshot may already have landed (remount / late mount)

    return () => {
      cancelled = true
      unsub()
    }
  }, [client])
}