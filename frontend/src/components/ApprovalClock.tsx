import { useSyncExternalStore } from 'react'
import type { Budgetable } from '../autoApprove'
import { clockSnapshot, clockView, subscribeClock } from '../approvalClock'
import { store, useUIState } from '../store'

/**
 * ApprovalClock — the countdown strip on an approval card and in the panel.
 *
 * Both the time-remaining label and the bar come out of the same `clockView`,
 * which is derived from the deadline itself — the very window the decision timer
 * will honour — and the shared per-frame clock (subscribeClock) both reads and
 * drives, so the label and the bar always agree and the bar reaches zero at
 * exactly the instant the store's timer fires the decision. Ticking the bar on a
 * whole-second ticker could never land there — a rounded percent always leaves a
 * slice on the last frame.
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
  // runs the loop, and nothing polls. The wall clock arrives as a subscription
  // rather than a Date.now() call here, because React requires render to be pure.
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
        {/* Sized off the same fraction the label's seconds are derived from, so
            the bar shrinks to empty at exactly the instant the deadline passes.
            The frame loop keeps `now` current, so no animation is needed. */}
        <div className="h-full bg-warn" style={{ width: `${view.fraction * 100}%` }} />
      </div>
    </div>
  )
}
