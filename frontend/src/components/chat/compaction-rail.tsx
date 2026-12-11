import { store, useUIState } from '../../store'
import * as compactionActions from '../../store-compaction'

/**
 * Context-compaction rail — a centered, non-intrusive overlay that reports
 * compaction progress (compaction UX, issue #32). It is deliberately a separate
 * overlay from the timeline rail: it carries no `data-rail-key`, so the rail
 * geometry never measures it and the main timeline rail cannot connect to it.
 *
 *  - while compaction runs: a pulsing marker + spinner flank a dark-pink,
 *    italic "Compacting…" label, with pink lines extending to either edge;
 *  - once done: the marker/spinner/lines drop away and the label becomes a
 *    clickable "Compacted" that opens the summary in the content modal.
 */
export function CompactionRail() {
  const compaction = useUIState((s) => s.compaction)
  if (!compaction) return null

  if (compaction.phase === 'compacting') {
    return (
      <div
        className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center"
        aria-hidden="true"
      >
        <div className="flex w-full items-center gap-3 text-sm">
          <RailLine />
          <div className="flex shrink-0 items-center gap-3">
            <RailMarker />
            <span className="italic text-pink">Compacting<span className="ellipsis" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span></span>
          </div>
          <RailLine />
        </div>
      </div>
    )
  }

  // phase === 'compacted'
  return (
    <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center">
      <button
        type="button"
        className="pointer-events-auto rounded-md px-2 py-1 text-sm italic text-pink transition-colors hover:bg-surface hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-pink"
        onClick={() => compactionActions.openContentPanel(store, compaction.summary)}
        aria-label="Show compacted context"
      >
        Compacted
      </button>
    </div>
  )
}

/** A pink horizontal rule that extends from the label to the panel edge. */
function RailLine() {
  return <span className="block h-px flex-1 bg-pink/60" aria-hidden="true" />
}

/** The pulsing marker with a spinner in the compaction pink. */
function RailMarker() {
  return (
    <span className="relative flex h-6 w-6 shrink-0 items-center justify-center">
      <span
        className="absolute inset-0 h-6 w-6 compaction-spinner"
        aria-hidden="true"
        style={{
          border: '2px solid transparent',
          borderTopColor: 'var(--color-pink)',
          borderRadius: '9999px',
        }}
      />
      <span
        className="relative z-10 h-2 w-2 rounded-full bg-pink compaction-pulse"
        aria-hidden="true"
      />
    </span>
  )
}
