import { useSyncExternalStore } from 'react'
import type { Budgetable } from '../autoApprove'
import { clockSnapshot, clockView, subscribeClock } from '../approvalClock'
import { store, useUIState } from '../store'

/**
 * ApprovalClock — the countdown strip on an approval card and in the panel.
 *
 * The label and the bar are both derived from the same clockView() — the one
 * reading of the deadline that the seconds label uses — so the two can never
 * disagree about the remaining time, and both land on zero at the same instant
 * the store's timer fires the decision. A self-running CSS animation sized by
 * the armed budget was tried first and drained several seconds early, because
 * the per-second re-seek could not keep both the animation and the deadline on
 * the same clock. The bar is a plain width transition off view.percent now,
 * which carries no timing of its own to drift.
 * Renders nothing while auto-approve is off, so default cards are unchanged —
 * which is why `className` styles the root here rather than the component
 * carrying a margin that would show up as a gap in an idle card.
 */
const noTick = () => () => {}

export function ApprovalClock({ approval, className = '' }: { approval: Budgetable; className?: string }) {
  const auto = useUIState((s) => s.autoApprove)
  const deadline = auto.deadlines[approval.id]
  const running = auto.on && deadline?.mode === 'running'
  // Only a running clock subscribes: with the mode off — the default — no card
  // ticks at all, and the shared interval never starts. The wall clock arrives
  // as a subscription rather than a Date.now() call here, because React
  // requires render to be pure.
  const now = useSyncExternalStore(running ? subscribeClock : noTick, clockSnapshot, clockSnapshot)
  const view = clockView(deadline, auto.on, now)
  if (view.kind === 'idle') return null

  if (view.kind === 'fired') {
    // The track stays, empty, so the strip does not jump as the card resolves.
    return (
      <div className={`min-w-0 flex-1 text-faint ${className}`}>
        <div>{view.label}</div>
        <div className="mt-1 h-[2px] w-full overflow-hidden rounded bg-line" />
      </div>
    )
  }

  if (view.kind !== 'running') {
    const hint =
      view.kind === 'manual'
        ? 'Auto-approve is forward-only: this request was already waiting when the mode was turned on, so no timer will ever fire it.'
        : 'You took this countdown back — approve or dismiss it yourself.'
    return (
      <div className={`min-w-0 flex-1 text-faint ${className}`} title={hint}>
        {view.label}
      </div>
    )
  }

  // The bar reads its width off the same view.percent the label above derives
  // from, so the two always agree. The CSS transition only smooths the per-second
  // tick — it owns no timing of its own, so it cannot drift from the deadline.
  return (
    <div className={`min-w-0 flex-1 ${className}`}>
      <div className="flex items-center gap-2 text-warn">
        <span>{view.label}</span>
        <button
          type="button"
          onClick={() => store.cancelApprovalClock(approval.id)}
          title="Stop the countdown — you will approve or dismiss this one yourself"
          className="text-dim underline decoration-linestrong underline-offset-2 hover:text-mute transition-colors"
        >
          cancel timer
        </button>
      </div>
      <div className="mt-1 h-[2px] w-full overflow-hidden rounded bg-line">
        <div className="clock-bar h-full bg-warn" style={{ width: `${view.percent}%` }} />
      </div>
    </div>
  )
}
