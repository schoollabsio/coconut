import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { Budgetable } from '../autoApprove'
import { clockSnapshot, clockView, runningClockPercent, subscribeClock } from '../approvalClock'
import { store, useUIState } from '../store'

/**
 * ApprovalClock — the countdown strip on an approval card and in the panel.
 *
 * The label and the bar both derive from one source of truth — the armed
 * deadline (expiresAt, totalMs) plus the wall clock read at paint time — so
 * they can never disagree with each other or with the timer that will
 * actually fire the decision. The bar is a single width driven one frame at a
 * time (requestAnimationFrame), not a CSS animation: an animation sized from
 * elapsed time re-derives its end time whenever the component re-renders, so a
 * tick, a re-mount and a throttled window all land it somewhere slightly
 * different — visibly run out early, growing with the budget. Reading
 * (expiresAt - now) / totalMs every frame is the same number the label shows,
 * at frame resolution. The per-second ticker still keeps the seconds label
 * current, and both agree by construction.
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
  const barRef = useRef<HTMLDivElement | null>(null)

  // The bar is driven from the same source as the label: the armed deadline and
  // the wall clock at paint time. One frame at a time, with no React re-render
  // and no CSS animation to fight about restart timing — so the bar reaches
  // zero exactly when the decision fires, not several seconds early. A running
  // deadline that is cancelled or fires leaves the effect (and its cleanup)
  // with the consumer. Under prefers-reduced-motion the bar stays a static
  // render-time width (updated by the ticker, like the label) instead of sweeping.
  useEffect(() => {
    if (!running || !deadline || deadline.mode !== 'running') return
    const expiresAt = deadline.expiresAt
    const totalMs = deadline.totalMs
    const node = barRef.current
    if (!node) return
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    let raf = 0
    const sync = () => {
      node.style.width = `${runningClockPercent({ mode: 'running', expiresAt, totalMs }, Date.now())}%`
      raf = requestAnimationFrame(sync)
    }
    raf = requestAnimationFrame(sync)
    return () => cancelAnimationFrame(raf)
  }, [running, deadline])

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
        {/* Static width is the render-time fallback (and the reduced-motion
            resting state); the effect keeps it honest frame by frame. */}
        <div ref={barRef} className="h-full bg-warn" style={{ width: `${view.percent}%` }} />
      </div>
    </div>
  )
}
