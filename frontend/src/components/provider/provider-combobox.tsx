import { useCallback, useEffect, useRef, useState } from 'react'
import { BackendClient } from '../../backend'
import { Cmd, type AuthModel, type AuthProviderStatus } from '../../protocol'
import { store, useUIState } from '../../store'
import { useAuthStatus } from '../../use-auth-status'
import { activeSelection, chipClass, chipLabels, dotClass, saveSelection } from './chip-utils'
import { comboboxGroups, comboboxRows, initialActiveIndex } from './combobox-utils'
import { ComboboxPopover } from './combobox-popover'
import { providerName } from './pieces'

/** "No provider configured" — the old chip's empty state, relocated: the
 *  button opens Settings → Provider. */
function NoProviderButton() {
  return (
    <button
      onClick={() => store.setSettingsOpen(true)}
      title="No provider configured — open Settings → Provider"
      className="no-drag flex items-center gap-1.5 rounded-md px-2 py-1 hover:bg-surface2 transition-colors"
    >
      <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-faint" />
      <span className="whitespace-nowrap font-mono text-xs text-faint">no provider</span>
    </button>
  )
}

/**
 * The auth.models cache for the combobox: fetches one provider's models
 * unless the store already cached them (an empty array counts as cached —
 * the fetch landed with nothing to list) and warms the active provider on
 * mount so the button can show a friendly model name. settings.changed wipes
 * the store cache (see useAuthStatus), so a later openBox re-fetches.
 */
function useProviderModels(client: BackendClient, activeId: string, configured: boolean) {
  const fetchModels = useCallback(
    (pid: string) => {
      if (store.state.auth.modelsByProvider[pid] !== undefined) return
      void client
        .command<{ models: AuthModel[] }>(Cmd.AuthModels, { provider: pid })
        .then((resp) => store.setAuthModels(resp.ok && resp.payload ? resp.payload.models ?? [] : [], pid))
        .catch(() => store.setAuthModels([], pid))
    },
    [client],
  )

  useEffect(() => {
    if (!activeId || !configured) return
    fetchModels(activeId)
  }, [fetchModels, activeId, configured])

  return fetchModels
}

/**
 * The combobox's derived view state: signed-in providers, the filtered
 * groups/rows for the current query, and the highlighted row (the arrow-key
 * target when it still lands on a model row, else the live selection —
 * pre-highlighted — else the first model row).
 */
function comboboxView(
  providers: AuthProviderStatus[] | undefined,
  modelsByProvider: Record<string, AuthModel[]>,
  activeId: string,
  currentModelId: string,
  query: string,
  navIdx: number | null,
) {
  const signedIn = (providers ?? []).filter((p) => p.configured)
  const groups = comboboxGroups(providers ?? [], modelsByProvider, query)
  const rows = comboboxRows(groups, activeId, currentModelId)
  const activeIdx = navIdx !== null && rows[navIdx]?.kind === 'model' ? navIdx : initialActiveIndex(rows)
  return { signedIn, groups, rows, activeIdx, activeRowId: rows[activeIdx]?.id }
}

/**
 * The composer's provider/model picker: one "<provider> / <model>" button
 * opening a filterable combobox — a search field plus a single list of every
 * signed-in provider's models, grouped by provider (Copilot-style). Picking an
 * entry applies provider + model together through configuration.select; the
 * backend chooses an in-flight literal switch or a restart when required.
 * Models for all signed-in
 * providers are fetched on popover open and cached per provider in the store;
 * useAuthStatus lives here now and clears that cache + re-resolves status on
 * every settings.changed, so reopening revalidates.
 */
export function ProviderModelCombobox({ client }: { client: BackendClient }) {
  const status = useAuthStatus(client)
  const modelsByProvider = useUIState((s) => s.auth.modelsByProvider)
  const { activeId, active, configured, activeModel } = activeSelection(status)
  const fetchModels = useProviderModels(client, activeId, configured)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  // Explicit arrow-key navigation; null = "not navigated yet", so the highlight
  // derives from the rows (live selection, else first model row) and re-anchors
  // itself whenever the filter or catalog changes — no setState-in-effect.
  const [navIdx, setNavIdx] = useState<number | null>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const closeBox = () => {
    setOpen(false)
    setQuery('')
    setNavIdx(null)
    buttonRef.current?.focus()
  }

  // Escape closes the popover wherever focus is (backdrop click handled inline).
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeBox()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  // Opening focuses the search field (type-to-filter).
  useEffect(() => {
    if (open) searchRef.current?.focus()
  }, [open])

  const signedIn = (status?.providers ?? []).filter((p) => p.configured)
  const activeModels = modelsByProvider[activeId] ?? []
  const { currentModelId, modelLabel } = chipLabels(activeModel, activeId, activeModels)
  const { groups, rows, activeIdx, activeRowId } = comboboxView(
    status?.providers,
    modelsByProvider,
    activeId,
    currentModelId,
    query,
    navIdx,
  )

  // Keep the highlighted row visible while arrowing through a long list.
  useEffect(() => {
    if (!open || !activeRowId) return
    document.getElementById(activeRowId)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeRowId])

  if (!active) {
    return <NoProviderButton />
  }

  const openBox = () => {
    setQuery('')
    setNavIdx(null)
    setOpen(true)
    // One fetch per provider the store hasn't cached — never per keystroke.
    for (const p of signedIn) fetchModels(p.id)
  }

  const apply = async (provider: string, model: string) => {
    if (busy) return
    setBusy(true)
    setOpen(false)
    setQuery('')
    setNavIdx(null)
    try {
      await saveSelection(client, provider, model)
    } catch (err) {
      store.pushNotification('error', String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="no-drag relative min-w-0">
      <button
        ref={buttonRef}
        onClick={() => (open ? closeBox() : openBox())}
        disabled={busy}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls="provider-model-listbox"
        title={`Model: ${currentModelId || 'unset'} — click to switch provider or model`}
        className={chipClass(busy)}
      >
        <span className={dotClass(configured)} />
        <span className="whitespace-nowrap font-mono text-xs text-mute">
          {providerName(active)}
          <span className="text-faint"> / </span>
          <span className={configured && !activeModel ? 'text-warn' : ''}>{modelLabel}</span>
        </span>
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={closeBox} />
          <div className="absolute bottom-full left-0 z-50 mb-1 w-72 overflow-hidden rounded-lg border border-line bg-base shadow-xl">
            <ComboboxPopover
              query={query}
              onQuery={(q) => {
                setQuery(q)
                setNavIdx(null)
              }}
              groups={groups}
              rows={rows}
              modelsByProvider={modelsByProvider}
              activeIdx={activeIdx}
              onNavigate={setNavIdx}
              onPick={(providerId, modelId) => void apply(providerId, modelId)}
              onClose={closeBox}
              searchRef={searchRef}
            />
          </div>
        </>
      )}
    </div>
  )
}