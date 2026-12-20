import { useState } from 'react'
import type { BackendClient } from '../backend'
import { useUIState } from '../store'
import { UpdateCard } from './update-card'

/**
 * Update chip (issue #103) — the small version badge in the header, next to
 * the gear. Three renderings:
 *
 *   at rest (no update, or dismissed for the current latestVersion):
 *     the stamped version, dim, NO click behavior (no affordance) — the
 *     header stays quiet.
 *   update.available && not dismissed:
 *     the `v{current} → v{latest}` update badge (abbreviated) with a pulsing
 *     dot; click opens the Update Card (the only entry point to install /
 *     open-release / dismiss).
 *
 * Availability is only ever backend-derived (the update slice); the chip
 * never computes it, and it never auto-refreshes a check (force-refresh lives
 * in the settings → Updates panel).
 */
export function UpdateChip({ client }: { client: BackendClient }) {
  const version = useUIState((s) => s.version)
  const update = useUIState((s) => s.update)
  const dismissedUpdateKey = useUIState((s) => s.dismissedUpdateKey)
  const [cardOpen, setCardOpen] = useState(false)

  const latest = update.latestVersion ?? ''
  const showUpdate = update.available && dismissedUpdateKey !== latest

  if (!showUpdate) {
    // Dim, quiet version badge — no click behavior, no affordance. Covers
    // both "no update" and "dismissed for this latestVersion".
    return (
      <span
        title="no update available"
        className="no-drag shrink-0 select-none px-2 py-1 rounded-lg font-mono text-xs text-faint"
      >
        {version}
      </span>
    )
  }

  return (
    <div className="no-drag relative shrink-0">
      <button
        aria-label="Update available"
        title={`${latest} — release notes available`}
        onClick={() => setCardOpen((open) => !open)}
        className="flex items-center gap-1.5 px-2 py-1 rounded-lg border border-accent/40 bg-accent-soft text-accent hover:bg-accent/20 transition-colors"
      >
        <span className="w-1.5 h-1.5 rounded-full bg-accent animate-pulse" aria-hidden="true" />
        <span className="font-mono text-xs">
          v{abbrev(update.currentVersion)} → v{abbrev(latest)}
        </span>
      </button>
      {cardOpen && <UpdateCard client={client} onDismissed={() => setCardOpen(false)} />}
    </div>
  )
}

/** Abbreviated form for the badge: strip a leading 'v' the badge re-adds, so
 *  'v1.2.3' and '1.2.3' both render as 'v1.2.3' (never 'vv1.2.3'). */
function abbrev(version: string): string {
  return version.startsWith('v') ? version.slice(1) : version
}