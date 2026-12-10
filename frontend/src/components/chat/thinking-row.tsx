import { memo, useEffect, useRef, useState } from 'react'
import type { ChatMessage } from '../../protocol'
import { RailMarker } from './rail-marker'
import { formatThinkingDuration } from './chat-utils'
import { store } from '../../store'

type ThinkingRowProps = {
  railKey: string
  message: ChatMessage
  expanded: boolean
}

/**
 * The top-level row of a thinking group: the "Thought for N" line on the main
 * spine. Clicking toggles the group, like a tool-call group. While the thinking
 * stream is alive the label counts up from the first rendered token (a
 * client-side estimate) and the node pulses; when the completed event lands,
 * the authoritative thinkingMs takes over and the pulse stops.
 */
export default memo(function ThinkingRow({ railKey, message, expanded }: ThinkingRowProps) {
  const isDone = message.thinkingDone === true
  const startedAtRef = useRef<number | null>(null)
  const [elapsedMs, setElapsedMs] = useState<number | null>(null)

  useEffect(() => {
    if (isDone) return
    if (startedAtRef.current === null) startedAtRef.current = Date.now()
    const tick = () => setElapsedMs(Date.now() - (startedAtRef.current ?? Date.now()))
    tick()
    const id = window.setInterval(tick, 250)
    return () => window.clearInterval(id)
  }, [isDone])

  const durationMs = isDone ? message.thinkingMs : elapsedMs
  const label = durationMs != null ? `Thought for ${formatThinkingDuration(durationMs)}` : 'Thought for a moment'

  return (
    <button
      type="button"
      onClick={() => store.toggleGroup(railKey)}
      className={`grid w-full grid-cols-[20px_1fr] gap-x-1.5 rounded-[6px] text-left text-[13px] leading-[1.4] transition-colors ${expanded ? 'pb-[14px]' : 'pb-[22px]'}`}
    >
      <RailMarker
        railKey={railKey}
        spanClassName={`relative z-10 h-[7px] w-[7px] rounded-full ${isDone ? 'border-2 border-dim bg-surface2' : 'border-2 border-dim bg-dim animate-pulse'}`}
      />
      <span className={`min-w-0 ${expanded ? 'font-medium text-ink' : 'italic text-dim'}`}>{label}</span>
    </button>
  )
}, (prev, next) => prev.message === next.message && prev.expanded === next.expanded)
