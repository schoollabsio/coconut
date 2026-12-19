import type { RefObject } from 'react'
import type { AuthModel } from '../../protocol'
import { moveActiveIndex, type ComboboxGroup, type ComboboxRow } from './combobox-utils'

/** Arrow/Home/End key → navigation action (anything else is typing or pick). */
const NAV_ACTIONS: Record<string, 'up' | 'down' | 'home' | 'end'> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  Home: 'home',
  End: 'end',
}

/**
 * The open popover of the provider/model combobox: the search field plus the
 * grouped listbox. Owns the keyboard contract — type-to-filter (the parent
 * holds the query), ↑/↓/Home/End to move the highlight, Enter to pick,
 * Escape to close (focus returns to the button, handled by the parent).
 * Pure render + key translation; every piece of state arrives as props.
 */
export function ComboboxPopover({
  query,
  onQuery,
  groups,
  rows,
  modelsByProvider,
  activeIdx,
  onNavigate,
  onPick,
  onClose,
  searchRef,
}: {
  query: string
  onQuery: (q: string) => void
  groups: ComboboxGroup[]
  rows: ComboboxRow[]
  modelsByProvider: Record<string, AuthModel[]>
  activeIdx: number
  onNavigate: (idx: number) => void
  onPick: (providerId: string, modelId: string) => void
  onClose: () => void
  searchRef: RefObject<HTMLInputElement | null>
}) {
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const action = NAV_ACTIONS[e.key]
    if (action) {
      e.preventDefault()
      onNavigate(moveActiveIndex(rows, activeIdx, action))
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      const row = rows[activeIdx]
      if (row && row.kind === 'model' && row.model) onPick(row.providerId, row.model.id)
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    }
  }

  return (
    <>
      <input
        ref={searchRef}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={onKey}
        placeholder="Filter providers and models…"
        aria-label="Filter providers and models"
        role="combobox"
        aria-expanded="true"
        aria-controls="provider-model-listbox"
        aria-autocomplete="list"
        aria-activedescendant={rows[activeIdx]?.id}
        className="w-full border-b border-line bg-transparent px-3 py-2 text-xs text-ink placeholder:text-faint outline-none"
      />
      <ComboboxList
        groups={groups}
        rows={rows}
        modelsByProvider={modelsByProvider}
        activeIdx={activeIdx}
        onHover={onNavigate}
        onPick={onPick}
      />
    </>
  )
}

/**
 * The listbox half: one non-selectable group header per provider, then its
 * selectable model rows. The groups/rows derivation lives in the parent (it
 * needs the same flat rows for keyboard navigation).
 */
function ComboboxList({
  groups,
  rows,
  modelsByProvider,
  activeIdx,
  onHover,
  onPick,
}: {
  groups: ComboboxGroup[]
  rows: ComboboxRow[]
  modelsByProvider: Record<string, AuthModel[]>
  activeIdx: number
  onHover: (idx: number) => void
  onPick: (providerId: string, modelId: string) => void
}) {
  const rowById = new Map(rows.map((r, i) => [r.id, { row: r, idx: i }]))

  return (
    <div id="provider-model-listbox" role="listbox" aria-label="Providers and models" className="max-h-72 overflow-y-auto py-1">
      {groups.length === 0 ? (
        <div className="px-3 py-2 text-sm text-faint">no matches</div>
      ) : (
        groups.map((g) => (
          <div key={g.provider.id} role="group" aria-label={g.label}>
            <div aria-hidden="true" className="px-3 pt-1.5 pb-1 text-xs font-mono uppercase tracking-wider text-faint">
              {g.label}
            </div>
            {g.models.length === 0 ? (
              <div className="px-3 py-2 text-sm text-faint">
                {modelsByProvider[g.provider.id] === undefined ? 'loading…' : 'no models listed'}
              </div>
            ) : (
              g.models.map((m) => {
                const entry = rowById.get(`cb-model-${g.provider.id}-${m.id}`)
                if (!entry) return null
                const { row, idx } = entry
                return (
                  <button
                    key={m.id}
                    id={row.id}
                    role="option"
                    aria-selected={row.selected}
                    onClick={() => onPick(g.provider.id, m.id)}
                    onMouseEnter={() => onHover(idx)}
                    className={`w-full flex items-baseline gap-2 px-3 py-1.5 text-left transition-colors ${
                      idx === activeIdx ? 'bg-surface2' : 'hover:bg-surface2'
                    }`}
                  >
                    <span className="w-3 shrink-0 self-center text-xs text-accent">{row.selected ? '✓' : ''}</span>
                    <span className="text-xs text-ink truncate">{row.label}</span>
                    {row.sub && <span className="text-xs text-faint truncate">{row.sub}</span>}
                  </button>
                )
              })
            )}
          </div>
        ))
      )}
    </div>
  )
}