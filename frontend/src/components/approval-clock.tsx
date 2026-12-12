import { useSyncExternalStore } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faX } from '@fortawesome/free-solid-svg-icons'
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

export function ApprovalClock({
  view,
  onClick,
  className = '',
}: {
  view: ClockView
  /** Cancel the running timer. Absent → the badge is read-only. */
  onClick?: () => void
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

  // A cancellable badge is a control: pointer cursor, focusable, and the
  // countdown is swapped for an X on hover so the cancel action is discoverable.
  const cancellable = typeof onClick === 'function'
  const hoverTitle = cancellable
    ? 'Cancel timer — hover for the X, click to cancel'
    : 'Auto-approve countdown — fires on its own'

  return (
    <div
      className={`relative h-11 w-11 shrink-0 self-center group ${cancellable ? 'cursor-pointer' : ''} ${className}`}
      title={hoverTitle}
      onClick={cancellable ? (e) => {
        e.stopPropagation()
        onClick!()
      } : undefined}
      role={cancellable ? 'button' : undefined}
      tabIndex={cancellable ? 0 : undefined}
      onKeyDown={cancellable ? (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick!()
        }
      } : undefined}
    >
      {/* Track: the empty ring. */}
      <div className="absolute inset-0 rounded-full bg-black/40" />
      {/* The yellow stopwatch — full at start, drains clockwise from the top.
          Duration/delay come from the same armed budget the timer honours. */}
      <div
        className="badge-drain absolute inset-0 rounded-full"
        style={{ animationDuration: `${view.totalMs}ms`, animationDelay: `${-elapsed}ms` }}
      />
      {/* Face: dark disc with the time left. The countdown shows by default; on
          hover the X fades in over it (the countdown dims) to signal the cancel.
          The X is a separate layer so the ring keeps draining behind it. */}
      <div className="absolute inset-[7px] flex items-center justify-center rounded-full border border-line bg-[#14161a]">
        <span className={`font-mono text-[11px] font-semibold leading-none tabular-nums text-warn transition-opacity duration-100 ${cancellable ? 'group-hover:opacity-0' : ''}`}>
          {secondsLabel(view.leftMs)}
        </span>
        {cancellable && (
          <span className="absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-100 group-hover:opacity-100">
            <FontAwesomeIcon icon={faX} className="h-3 w-3 text-warn" aria-hidden />
          </span>
        )}
      </div>
    </div>
  )
}
