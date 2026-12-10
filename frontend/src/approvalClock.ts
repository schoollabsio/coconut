/**
 * approvalClock — how one approval's clock reads, as pure functions so the
 * wording and the bar are testable without rendering. Both come out of the
 * deadline itself — the same number the timer was scheduled from — so the card
 * can never advertise more time than it will actually give you.
 */
import { remainingMs, secondsLabel, type Deadline } from './autoApprove'

export const CLOCK_SPENT_LABEL = 'timer cancelled · waiting for your decision'
/** The budget ran out and the decision went out with it. Deliberately not the
 *  `cancelled` wording: that one tells the user they took the decision back,
 *  and here the timer took it. */
export const CLOCK_FIRED_LABEL = 'auto-approved'
/** Arming is forward-only, so an approval that predates the switch has no clock
 *  and never will — the line says so, or "why didn't THAT one auto-approve?"
 *  becomes the mystery. */
export const CLOCK_MANUAL_LABEL = 'no timer · it was already waiting'

export type ClockView =
  /** Nothing to show: the mode is off, or this approval has no clock. */
  | { kind: 'idle' }
  /** Counting down. `fraction` is the time REMAINING as a 0..1 share of the
   *  budget the timer was armed with, unrounded — the bar's width, so it shrinks
   *  smoothly to empty. `label` and `fraction` come out of this one `view`, so
   *  they always agree with each other and with the deadline. */
  | { kind: 'running'; label: string; fraction: number; totalMs: number; leftMs: number }
  /** The clock ran out and fired; nothing left to count. */
  | { kind: 'fired'; label: string }
  /** The user took the countdown back, for good. */
  | { kind: 'spent'; label: string }
  /** Never armed, because it was already waiting when the mode came on. */
  | { kind: 'manual'; label: string }

/** The card line for a clock. `on` is the per-window switch, not a clock
 *  property: with the mode off there is no countdown to advertise even if a
 *  stale deadline is still in the map.
 *
 *  Note what is deliberately NOT a parameter: the approval's `what`/`why`. The
 *  denominator is `deadline.totalMs` — the budget the timer was armed with — so
 *  the bar can be sized off the very window the timer will honour. */
export function clockView(deadline: Deadline | undefined, on: boolean, now: number): ClockView {
  if (!on || !deadline) return { kind: 'idle' }
  if (deadline.mode === 'fired') return { kind: 'fired', label: CLOCK_FIRED_LABEL }
  if (deadline.mode === 'cancelled') return { kind: 'spent', label: CLOCK_SPENT_LABEL }
  if (deadline.mode === 'manual') return { kind: 'manual', label: CLOCK_MANUAL_LABEL }

  const left = remainingMs(deadline, now)
  const totalMs = deadline.totalMs
  const fraction = Math.max(0, Math.min(1, left / totalMs))
  // The gap between this and `fired` is the window between the expiry the maths
  // can see and the moment the store's timer actually lands.
  if (left === 0) return { kind: 'running', label: 'auto-approving…', fraction: 0, totalMs, leftMs: 0 }
  return { kind: 'running', label: `auto-approves in ${secondsLabel(left)}`, fraction, totalMs, leftMs: left }
}

/** How many approvals are counting down right now. "On" alone does not say
 *  whether anything is actually armed, so the header chip shows this number. */
export function runningCount(deadlines: Record<string, Deadline>): number {
  return Object.values(deadlines).filter((deadline) => deadline.mode === 'running').length
}

// -------------------------------------------------------------------- now ----

type TickListener = () => void

const tickListeners = new Set<TickListener>()
let frameId: number | null = null

/** The countdown's "now", in RAW milliseconds, read by the rAF loop below.
 *
 *  useSyncExternalStore needs a getSnapshot that is stable until a change is
 *  announced, so the wall clock lives here rather than in render. It is
 *  deliberately NOT quantised to whole seconds: flooring biased every painted
 *  countdown up to a full second ahead of the time actually left, so a card
 *  still read "1s" with a 10-20% bar at the instant the timer fired. */
let currentNow = Date.now()

export function clockSnapshot(): number {
  return currentNow
}

/** Re-read the wall clock and re-render every countdown. App.tsx also calls it
 *  when the window comes back, where the frame loop may have been throttled
 *  (or slept clean through) while the window was hidden. */
export function refreshClock(): void {
  currentNow = Date.now()
  for (const listener of [...tickListeners]) listener()
}

function frameStep(): void {
  refreshClock()
  frameId = tickListeners.size > 0 ? requestAnimationFrame(frameStep) : null
}

/** Re-render every visible countdown on EVERY frame, so the time-remaining
 *  label and the drain bar always read the same instant — and the bar reaches
 *  zero at exactly the instant the timer fires. The loop runs only while at
 *  least one countdown is mounted, so ten pending approvals cost one frame
 *  loop rather than ten, and an idle UI costs nothing. */
export function subscribeClock(listener: TickListener): () => void {
  tickListeners.add(listener)
  if (frameId === null) {
    // Baseline for the first paint: a fresh countdown must not render against
    // the stale `now` whatever counted down here last.
    currentNow = Date.now()
    frameId = requestAnimationFrame(frameStep)
  }
  return () => {
    tickListeners.delete(listener)
    if (tickListeners.size === 0 && frameId !== null) {
      cancelAnimationFrame(frameId)
      frameId = null
    }
  }
}
