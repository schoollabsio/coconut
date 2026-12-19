import { useCallback, useEffect, useRef, useState } from 'react'
import { BackendClient } from '../backend'
import { Cmd, type ConfigProblem, type SettingsValidateResult } from '../protocol'
import { store, useUIState } from '../store'

const VALIDATE_DEBOUNCE_MS = 350

/** Saving is blocked while invalid, busy, or with nothing new to save. */
function saveBlocked(hasErrors: boolean, validating: boolean, saving: boolean, draft: string | null, dirty: boolean): boolean {
  return hasErrors || validating || saving || draft == null || !dirty
}

/** Derive the editor's text + dirty flag from the store draft and the YAML
 *  persisted on disk (the reset point for "discard"). */
function draftOutcome(draft: string | null, savedYaml: string | null): { text: string; dirty: boolean } {
  if (draft == null) return { text: '', dirty: false }
  return { text: draft, dirty: draft !== (savedYaml ?? '') }
}

/**
 * Advanced settings: raw settings.yaml editor with live backend validation.
 * The working draft lives in the store, so it survives tab switches and
 * modal close/reopen; saving or discarding clears it. Errors block saving
 * (Save disabled + save round-trip re-validates); warnings are shown but
 * allow saving. Kept as the escape hatch below the structured Provider panel.
 */
export function AdvancedPanel({ client }: { client: BackendClient }) {
  const draft = useUIState((s) => s.settingsDraft)
  const savedYaml = useUIState((s) => s.settingsYaml)
  const { text, dirty } = draftOutcome(draft, savedYaml)
  const [problems, setProblems] = useState<ConfigProblem[]>([])
  const [validating, setValidating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  // Monotonic token so stale validate responses never overwrite newer ones.
  const validateSeq = useRef(0)
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const runValidation = useCallback((text: string) => {
    const seq = ++validateSeq.current
    setValidating(true)
    void client
      .command<SettingsValidateResult>(Cmd.SettingsValidate, { yaml: text })
      .then((resp) => {
        if (seq !== validateSeq.current) return
        if (resp.ok && resp.payload) {
          setProblems(resp.payload.problems ?? [])
        } else {
          setProblems([{ severity: 'error', message: resp.error?.message ?? 'validation failed' }])
        }
      })
      .catch((err) => {
        if (seq !== validateSeq.current) return
        setProblems([{ severity: 'error', message: String(err) }])
      })
      .finally(() => {
        if (seq === validateSeq.current) setValidating(false)
      })
  }, [client])

  // Seed the store draft from disk on mount (or after a discard). An existing
  // draft — e.g. from a tab switch — is kept as-is.
  useEffect(() => {
    if (draft != null) return
    let cancelled = false
    void client.command<{ yaml: string }>(Cmd.SettingsGet, {}).then((resp) => {
      if (cancelled) return
      const loaded = resp.ok && resp.payload ? resp.payload.yaml : '# failed to load settings\n'
      store.setSettingsDraft(loaded)
    })
    return () => {
      cancelled = true
    }
  }, [client, draft])

  // Validate the in-flight text (debounced) whenever it changes.
  useEffect(() => {
    if (draft == null) return
    if (debounceTimer.current) clearTimeout(debounceTimer.current)
    debounceTimer.current = setTimeout(() => runValidation(draft), VALIDATE_DEBOUNCE_MS)
    return () => {
      if (debounceTimer.current) clearTimeout(debounceTimer.current)
    }
  }, [draft, runValidation])

  useEffect(() => () => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current)
  }, [])

  const onChange = (value: string) => {
    store.setSettingsDraft(value)
    setSaveError(null)
  }

  const hasErrors = problems.some((p) => p.severity === 'error')
  const close = () => store.setSettingsOpen(false)

  const save = async () => {
    if (saveBlocked(hasErrors, validating, saving, draft, dirty)) return
    setSaving(true)
    setSaveError(null)
    try {
      const resp = await client.command<SettingsValidateResult>(Cmd.SettingsSave, { yaml: draft })
      if (!resp.ok) {
        // Backend re-validates authoritatively; surface its problems.
        const serverProblems = resp.payload?.problems
        if (serverProblems?.length) setProblems(serverProblems)
        setSaveError(resp.error?.message ?? 'save failed')
        return
      }
      store.setSettingsDraft(null)
      close()
    } catch (err) {
      setSaveError(String(err))
    } finally {
      setSaving(false)
    }
  }

  const discard = () => {
    store.setSettingsDraft(null)
    setProblems([])
    setSaveError(null)
  }

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center justify-between px-4 py-2 shrink-0 border-b border-line/60">
        <span className="text-xs font-mono text-mute">settings.yaml</span>
        {validating && <span className="text-xs text-dim">validating…</span>}
      </div>

      <textarea
        value={text}
        onChange={(e) => onChange(e.target.value)}
        spellCheck={false}
        aria-label="Settings YAML"
        className="flex-1 min-h-0 bg-base px-4 py-3 text-ink font-mono text-xs leading-relaxed outline-none resize-none"
      />

      <ProblemsList problems={problems} saveError={saveError} />

      <AdvancedFooter
        dirty={dirty}
        hasErrors={hasErrors}
        validating={validating}
        saving={saving}
        onSave={() => void save()}
        onDiscard={discard}
        onClose={close}
      />
    </div>
  )
}

function ProblemsList({ problems, saveError }: { problems: ConfigProblem[]; saveError: string | null }) {
  if (problems.length === 0 && !saveError) return null
  return (
    <div className="border-t border-line px-4 py-2 max-h-36 overflow-y-auto shrink-0">
      {saveError && (
        <div className="flex gap-2 py-0.5 text-xs">
          <span className="text-danger shrink-0">✕</span>
          <span className="text-danger">{saveError}</span>
        </div>
      )}
      {problems.map((p, i) => (
        <div key={i} className="flex gap-2 py-0.5 text-xs">
          <span className={`shrink-0 ${p.severity === 'error' ? 'text-danger' : 'text-warn'}`}>
            {p.severity === 'error' ? '✕' : '⚠'}
          </span>
          <span className={p.severity === 'error' ? 'text-danger' : 'text-warn/80'}>{p.message}</span>
        </div>
      ))}
    </div>
  )
}

function AdvancedFooter({
  dirty,
  hasErrors,
  validating,
  saving,
  onSave,
  onDiscard,
  onClose,
}: {
  dirty: boolean
  hasErrors: boolean
  validating: boolean
  saving: boolean
  onSave: () => void
  onDiscard: () => void
  onClose: () => void
}) {
  const disabled = hasErrors || validating || saving || !dirty
  const title = hasErrors ? 'Fix the errors above to save' : !dirty ? 'No changes to save' : undefined
  return (
    <div className="flex items-center justify-between border-t border-line px-4 py-2.5 shrink-0">
      <span className="text-xs">
        {dirty ? (
          <span className="text-warn">● unsaved changes — kept until you save or discard</span>
        ) : (
          <span className="text-faint">saving restarts the agent with the new config</span>
        )}
      </span>
      <div className="flex gap-2">
        {dirty && (
          <button
            onClick={onDiscard}
            className="px-3 py-1.5 rounded-lg text-xs text-faint hover:text-ink hover:bg-surface2 transition-colors"
            title="Discard the unsaved changes and reload from disk"
          >
            Discard
          </button>
        )}
        <button
          onClick={onClose}
          className="px-3 py-1.5 rounded-lg text-xs text-mute hover:text-ink hover:bg-surface2 transition-colors"
        >
          Close
        </button>
        <button
          onClick={onSave}
          disabled={disabled}
          title={title}
          className="px-3 py-1.5 rounded-lg text-xs bg-accent hover:bg-accenthover disabled:opacity-50 disabled:cursor-not-allowed text-onaccent transition-colors"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </div>
  )
}
