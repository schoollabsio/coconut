import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BackendClient } from '../../backend'
import { Cmd, type AuthModel, type AuthProviderStatus } from '../../protocol'
import { store, useUIState } from '../../store'
import { useAuthStatus } from '../../use-auth-status'
import { activeSelection, chipLabels, saveSelection } from './chip-utils'
import { comboboxGroups, comboboxRows, initialActiveIndex } from './combobox-utils'
import { ComboboxPopover } from './combobox-popover'
import { ComboboxButton } from './combobox-button'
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
 *
 * Guards against two ways a fetch can land too late:
 *  - a per-provider sequence guard (modelsSeq) drops responses from superseded
 *    fetches, so a stale fetch can never clobber a newer one;
 *  - a generation guard (modelsGeneration, bumped by clearAuthModels) drops
 *    responses from fetches issued before a wipe — including a fetch in
 *    flight when settings.changed fired, which used to repopulate the
 *    cache with pre-change data.
 * Failures are never cached: a failed/non-ok response leaves the entry
 * absent (never `[]`), so reopening retries instead of showing a definitive
 * "no models listed", and the failure surfaces as a notification.
 */
function useProviderModels(client: BackendClient, activeId: string, configured: boolean) {
  // Per-provider sequence: a fetch is superseded only when a newer fetch for
  // the same provider is issued — a sibling provider's fetch never invalidates it.
  const modelsSeq = useRef(new Map<string, number>())

  const fetchModels = useCallback(
    (pid: string, isStale?: () => boolean) => {
      if (store.state.auth.modelsByProvider[pid] !== undefined) return
      const seq = (modelsSeq.current.get(pid) ?? 0) + 1
      modelsSeq.current.set(pid, seq)
      const generation = store.state.auth.modelsGeneration
      void client
        .command<{ models: AuthModel[] }>(Cmd.AuthModels, { provider: pid })
        .then((resp) => {
          if (seq !== modelsSeq.current.get(pid)) return
          if (generation !== store.state.auth.modelsGeneration) return
          if (isStale?.()) return
          // Only cache a successful fetch. A failure leaves the entry
          // absent so the next open retries.
          if (resp.ok && resp.payload) {
            store.setAuthModels(resp.payload.models ?? [], pid)
          } else {
            store.pushNotification('error', resp.error?.message ?? `failed to load models for ${pid}`)
          }
        })
        .catch(() => {
          if (seq !== modelsSeq.current.get(pid)) return
          if (generation !== store.state.auth.modelsGeneration) return
          if (isStale?.()) return
          store.pushNotification('error', `failed to load models for ${pid}`)
        })
    },
    [client],
  )

  useEffect(() => {
    if (!activeId || !configured) return
    let cancelled = false
    fetchModels(activeId, () => cancelled)
    return () => {
      cancelled = true
    }
  }, [fetchModels, activeId, configured])

  return fetchModels
}

/**
 * The combobox's derived view state: the filtered groups/rows for the current
 * query, and the highlighted row (the arrow-key target when it still lands on
 * a model row, else the live selection — pre-highlighted — else the first
 * model row).
 */
function comboboxView(
  providers: AuthProviderStatus[] | undefined,
  modelsByProvider: Record<string, AuthModel[]>,
  activeId: string,
  currentModelId: string,
  query: string,
  navIdx: number | null,
) {
  const groups = comboboxGroups(providers ?? [], modelsByProvider, query)
  const rows = comboboxRows(groups, activeId, currentModelId)
  const activeIdx = navIdx !== null && rows[navIdx]?.kind === 'model' ? navIdx : initialActiveIndex(rows)
  return { groups, rows, activeIdx, activeRowId: rows[activeIdx]?.id }
}

/**
 * The composer's provider/model picker: one "<provider> / <model>" button
 * opening a filterable combobox — a search field plus a single list of every
 * signed-in provider's models, grouped by provider (Copilot-style). Picking an
 * entry applies provider + model together through settings.save (the
 * dirty-Advanced-pane guard in saveSelection stays). Models for all signed-in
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

  const closeBox = (opts?: { restoreFocus?: boolean }) => {
    setOpen(false)
    setQuery('')
    setNavIdx(null)
    if (opts?.restoreFocus !== false) buttonRef.current?.focus()
  }

  // Escape closes the popover wherever focus is (backdrop click handled inline).
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      setQuery('')
      setNavIdx(null)
      buttonRef.current?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  // A settings change wipes status (active is null) and re-resolves it on
  // success: the popover's anchor and its open/query/nav state must not
  // survive the wipe, so reset them during render when the active provider
  // goes away. Status coming back does not re-open it — re-opening is the
  // user's click.
  const [prevActiveId, setPrevActiveId] = useState(activeId)
  if (prevActiveId !== activeId) {
    setPrevActiveId(activeId)
    if (!activeId) {
      setOpen(false)
      setQuery('')
      setNavIdx(null)
    }
  }

  // Opening focuses the search field (type-to-filter).
  useEffect(() => {
    if (open) searchRef.current?.focus()
  }, [open])

  const signedIn = useMemo(() => (status?.providers ?? []).filter((p) => p.configured), [status])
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
    // The popover's search input unmounts on pick — return focus to the button.
    buttonRef.current?.focus()
    try {
      await saveSelection(client, provider, model)
    } catch (err) {
      store.pushNotification('error', String(err))
    } finally {
      setBusy(false)
    }
  }

  if (!active) {
    return <NoProviderButton />
  }

  return (
    <div className="no-drag relative min-w-0">
      <ComboboxButton
        buttonRef={buttonRef}
        onClick={() => (open ? closeBox() : openBox())}
        disabled={busy}
        expanded={open}
        configured={configured}
        activeModel={activeModel}
        modelLabel={modelLabel}
        modelTooltip={currentModelId}
        provider={providerName(active)}
      />
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => closeBox({ restoreFocus: false })} />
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
              searchRef={searchRef}
            />
          </div>
        </>
      )}
    </div>
  )
}
