import { useSyncExternalStore } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faXmark } from '@fortawesome/free-solid-svg-icons'
import { secondsLabel, type Budgetable } from '../auto-approve'
import { clockSnapshot, clockView, subscribeClock, type ClockView } from '../approval-clock'
import { useUIState } from '../store'

/**
 * ApprovalClock — the auto-approve countdown badge.
 *
 * The badge media is the budget the timer was armed with: the yellow ring
 * starts full and drains clockwise from the top on a CSS animation (a
 * negative animation-delay resumes mid-countdown remounts and the per-second
 * tick), landing on the exact instant the timer fires — the same technique
 * the former bar used. The seconds label inside the face is the only thing
 * that re-renders on the tick.
 *
 * Only a running clock subscribes to the shared interval, so with auto-approve
 * off (the default) no badge anywhere ticks. A `manual` approval (which
 * predates the switch) renders nothing — the badge is a countdown surface and
 * there is no countdown to show.
 */
const noTick = () => () => {}

export function useApprovalClock(approval: Budgetable) {
  const auto = useUIState((s) => s.autoApprove)
  const deadline = auto.deadlines[approval.id]
  const running = auto.on && deadline?.mode === 'running'
  // The wall clock arrives as a subscription rather than a Date.now() call,
  // because React requires render to be pure.
  const now = useSyncExternalStore(running ? subscribeClock : noTick, clockSnapshot, clockSnapshot)
  const view = clockView(deadline, auto.on, now)
  return { running, view, deadline }
}

/**
 * When `onCancel` is supplied the badge becomes a button: clicking it cancels
 * the timer exactly like the old "cancel timer" link did. Hovering swaps the
 * countdown for an X, so the cancel action lives on the badge itself rather
 * than behind a separate control.
 */
export function ApprovalClock({
  view,
  onCancel,
  className = '',
}: {
  view: ClockView
  onCancel?: () => void
  className?: string
}) {
  if (view.kind === 'idle' || view.kind === 'manual') return null

  if (view.kind === 'fired' || view.kind === 'spent') {
    // Terminal states have no countdown to show; a small pill carries the
    // one-line fact, kept out of the badge slot so the card never invents
    // a ring that would lie about a deadline that already passed.
    return (
      <div className={`whitespace-nowrap rounded-full border border-line px-2 py-0.5 text-[11px] text-mute ${className}`}>
        {view.label}
      </div>
    )
  }

  const elapsed = Math.max(0, Math.min(view.totalMs, view.totalMs - view.leftMs))

  const title = onCancel
    ? 'Cancel the countdown — you will approve or dismiss this one yourself'
    : 'Auto-approve countdown — fires on its own'

  // The badge body: the draining ring over a dark disc that carries either the
  // countdown (default) or, on hover when cancellable, an X that signals the
  // cancel action. Everything fades so the swap reads as one gesture.
  const badge = (
    <div className={`relative h-11 w-11 shrink-0 self-center group ${className}`}>
      {/* Track: the empty ring. */}
      <div className="absolute inset-0 rounded-full bg-black/40" />
      {/* The yellow stopwatch — full at start, drains clockwise from the top.
          Duration/delay come from the same armed budget the timer honours. */}
      <div
        className="badge-drain absolute inset-0 rounded-full group-hover:opacity-0 transition-opacity"
        style={{ animationDuration: `${view.totalMs}ms`, animationDelay: `${-elapsed}ms` }}
      />
      {/* Face: dark disc with the time left. */}
      <div className="absolute inset-[7px] flex items-center justify-center rounded-full border border-line bg-[#14161a] group-hover:opacity-0 transition-opacity">
        <span className="font-mono text-[11px] font-semibold leading-none tabular-nums text-warn">
          {secondsLabel(view.leftMs)}
        </span>
      </div>
      {/* The cancel action, revealed on hover: the countdown is swapped for an X. */}
      {onCancel && (
        <div className="absolute inset-[7px] flex items-center justify-center rounded-full opacity-0 group-hover:opacity-100 transition-opacity">
          <FontAwesomeIcon icon={faXmark} className="w-3 h-3 text-warn" aria-hidden="true" />
        </div>
      )}
    </div>
  )

  if (!onCancel) return badge

  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onCancel() }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          onCancel()
        }
      }}
      className={`relative h-11 w-11 shrink-0 self-center cursor-pointer outline-none group ${className}`}
      title={title}
      aria-label="Cancel timer"
    >
      {badge}
    </button>
  )
}
