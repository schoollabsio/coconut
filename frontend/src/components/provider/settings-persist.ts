/**
 * The single settings.get → (draft guard) → settings.save round trip (issue
 * #187): every caller that rewrites settings.yaml — the apply flow, the model
 * combobox chip, and the custom-providers section — goes through here, so the
 * read-freshness, the dirty-draft refusal and the failure formatting exist
 * exactly once. YAML transformation stays with the caller: the `patch`
 * callback does the writing, this module only owns the round trip.
 */
import { BackendClient } from '../../backend'
import { Cmd, type SettingsValidateResult } from '../../protocol'
import { store } from '../../store'

/** Why a round trip did not save: the settings read failed, an unsaved
 *  Advanced-pane draft blocks the save, or the backend rejected the save. */
export type PersistSettingsFailure = {
  ok: false
  /** read failure: the read error message; draft guard: the refusal line;
   *  save failure: the validator's problems or the raw error. */
  message: string
  kind: 'read-failure' | 'draft-guard' | 'save-failure'
}

/** A rejected save shows the validator's problems joined, else the raw error,
 *  else the fallback line. */
export function saveFailureMessage(
  resp: { payload?: SettingsValidateResult; error?: { message?: string } },
  fallback: string = 'settings save failed',
): string {
  const problems = resp.payload?.problems?.map((p) => p.message).join(' · ')
  return problems || resp.error?.message || fallback
}

/**
 * The settings.get → settings.save round trips run one at a time, in call
 * order (review finding): a remove and a concurrent edit-submit (or a second
 * remove) each read the freshest YAML only after the previous save landed, so
 * a stale base can never win and resurrect a removed provider. The UI's
 * single mutation lock keeps the section serialized; this is the
 * action-level backstop for the same invariant — for every caller, not just
 * the custom-providers section.
 */
let persistChain: Promise<unknown> = Promise.resolve()

/**
 * Read the freshest YAML through the shared chain, refuse if the read fails or
 * the Advanced-pane draft is dirty, apply the patch, and save. The backend
 * re-validates; problems come back formatted via `saveFailureMessage`.
 */
export function persistSettingsPatch(
  client: BackendClient,
  patch: (yaml: string) => string,
): Promise<{ ok: true } | PersistSettingsFailure> {
  const run = persistChain.then(
    () => persistOnce(client, patch),
    () => persistOnce(client, patch),
  )
  persistChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/**
 * One round trip: read the freshest YAML, guard against a dirty Advanced-pane
 * draft (it lives only in the store — the on-disk YAML never includes it;
 * saving over it would silently drop the user's edits), apply the patch, save.
 */
async function persistOnce(
  client: BackendClient,
  patch: (yaml: string) => string,
): Promise<{ ok: true } | PersistSettingsFailure> {
  const cur = await client.command<{ yaml: string }>(Cmd.SettingsGet, {})
  if (!cur.ok || !cur.payload) {
    return { ok: false, kind: 'read-failure', message: cur.error?.message ?? 'failed to read settings' }
  }
  const pendingDraft = store.state.settingsDraft
  if (pendingDraft != null && pendingDraft !== cur.payload.yaml) {
    return {
      ok: false,
      kind: 'draft-guard',
      message: 'Save or discard your unsaved changes in Settings → Advanced first',
    }
  }
  const resp = await client.command<SettingsValidateResult>(Cmd.SettingsSave, { yaml: patch(cur.payload.yaml) })
  if (resp.ok) return { ok: true }
  return { ok: false, kind: 'save-failure', message: saveFailureMessage(resp) }
}
