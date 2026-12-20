import { useEffect, useRef } from 'react'
import type { BackendClient } from './backend'
import { Cmd, type AppVersionPayload, type UpdateCheckResult } from './protocol'
import { store } from './store'

/**
 * useUpdate — the update-feature bootstrap (issue #103), called once in
 * App.tsx alongside session.restore + snapshot:
 *
 *   1. `app.version` — fetched ONCE on mount (manager-level, like workspace —
 *      not backend-snapshot state) and cached into `version` in the store.
 *   2. `update.check` — fired fire-and-forget right AFTER the first snapshot
 *      lands (no bypassCache: a cache-served result is a perfectly good
 *      answer; the engine owns the 24h cache). The response goes through
 *      store.applyUpdateResult — the same wholesale-replace helper the
 *      update.available event uses.
 *
 * Never blocks boot: both calls are void-ed promises with .catch — a hung or
 * failing check cannot wedge the UI, and there is NO auto-retry (the backend
 * is silent by design; the settings → Updates panel is the explicit retry /
 * force-refresh path). Ref guards make the effect StrictMode-safe: setup runs
 * twice, but each command is issued at most once per app load.
 */
export function useUpdate(client: BackendClient): void {
  const versionFetched = useRef(false)
  const checkFired = useRef(false)

  useEffect(() => {
    if (!versionFetched.current) {
      versionFetched.current = true
      void client
        .command<AppVersionPayload>(Cmd.AppVersion, {})
        .then((resp) => {
          // Not cancellation-guarded: the store is the app-lifetime singleton
          // and a late version stamp is still the right answer (StrictMode
          // remounts must not drop the in-flight fetch).
          if (resp.ok && resp.payload?.version) store.set({ version: resp.payload.version })
        })
        .catch(() => {
          /* leave the 'dev' stamp; the version is cosmetic at boot */
        })
    }

    const fireCheck = () => {
      if (checkFired.current) return
      checkFired.current = true
      // Fire-and-forget: cache-first (no bypassCache), applied wholesale via
      // the shared helper. A rejection is terminal for this boot — the
      // settings panel is the only retry path (no auto-retry by design).
      void client
        .command<UpdateCheckResult>(Cmd.UpdateCheck, {})
        .then((resp) => {
          if (resp.ok && resp.payload) store.applyUpdateResult(resp.payload)
        })
        .catch(() => {
          /* silent by design */
        })
    }

    // Right after the snapshot lands: the store's `connected` flips exactly
    // when the first snapshot is adopted, so waiting on it (rather than
    // racing the message channel) puts the check after the snapshot carry.
    if (store.state.connected) fireCheck()
    const unsubscribe = store.subscribe(() => {
      if (store.state.connected) fireCheck()
    })

    return () => unsubscribe()
  }, [client])
}