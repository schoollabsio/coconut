/**
 * Update payloads (issue #102 — mirror of internal/protocol/protocol.go's
 * Update payload block). Split out of src/protocol.ts to keep that file
 * under its strict max-lines budget; re-exported from src/protocol.ts so
 * all existing imports keep working. Type-only move — no runtime change.
 */

/** update.check payload. bypassCache forces a fresh fetch of
 *  releases/latest, ignoring the 24h cache (<configDir>/update-cache.json).
 *  Absent/false → cache-first. */
export interface UpdateCheckPayload { bypassCache?: boolean }

/** Single schema shared by the update.check response, the
 *  update.available event payload, and the snapshot's update slice
 *  (byte-identical by construction). Only a strictly greater,
 *  strictly-semver release tag yields available: true; a dev/unparseable
 *  currentVersion is "not a release" (available: false); failures are
 *  silent (available: false + error code, no event, no cache write). */
export interface UpdateCheckResult {
  available: boolean
  currentVersion: string
  latestVersion?: string // verbatim release tag_name
  releaseUrl?: string // release html_url
  notes?: string // release body
  error?: string // stable failure code (absent on success)
}

/** update.install payload. started=true means the detached helper was
 *  spawned and the app is about to quit; every failure is an in-envelope
 *  error, never a payload. */
export interface UpdateInstallResult { started: boolean; tag?: string }

/** app.version response payload: the stamped binary version
 *  (ldflags -X main.version; see docs/plans/update-feature-plan.md).
 *  Moved here from src/protocol.ts (max-lines ratchet); re-exported from
 *  protocol.ts via `export *` so existing imports keep working. */
export interface AppVersionPayload {
  version: string
}

// update.open_release is pinned with NO payload ("Cmd.UpdateOpenRelease
// — {}") and no response data payload: the engine always opens the
// cached release URL, and a missing/corrupt cache responds with an
// in-envelope error (page never opened). There is deliberately no
// request/response type for it — the frontend gets the release URL from
// the snapshot's update slice.
