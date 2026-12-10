import { memo } from 'react'
import { RailMarker } from './RailMarker'
import type { ToolCall, ToolCallStatus } from '../../protocol'
import { store } from '../../store'

type Lane = 'main' | 'child'

type ToolRowProps = {
  railKey: string
  call: ToolCall
  lane: Lane
  focused: boolean
}

export default memo(function ToolRow({ railKey, call, lane, focused }: ToolRowProps) {
  const displayText = call.what || call.label
  const pending = call.status === 'pending_approval'
  // The hover-revealed view-diff link only makes sense for file edits that
  // carry a diff — bash calls have nothing to pin.
  const showDiffLink = !pending && call.tool === 'propose_edit' && !!call.diff

  const onClick = () => {
    if (pending) {
      store.focusApproval(call.approvalId ?? null)
      return
    }
    store.focusToolCall(call.id)
  }
  const viewDiff = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!call.diff) return
    const base = call.path ? call.path.split('/').pop() : undefined
    store.pinDiff({ title: base ? `Edit ${base}` : 'Diff', path: call.path ?? '', diff: call.diff })
  }

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick()
        }
      }}
      title={call.why || undefined}
      className={rowClassName(lane, pending, call.status === 'running', focused)}
    >
      {lane === 'child' && <div className="w-[10px] shrink-0" />}
      <RailMarker
        railKey={railKey}
        spanClassName={`relative z-10 h-[10px] w-[10px] rounded-full ${markerClass(call.status)}`}
      />
      <span className={`min-w-0 flex-1 ml-1.5 ${pending ? '' : 'opacity-90'}`}>
        <span className="block truncate font-medium">{displayText}</span>
        {call.why && <span className="block truncate ml-1 italic text-[12px] leading-[1.4] text-faint">{call.why}</span>}
        {showDiffLink && (
          <button type="button" onClick={viewDiff} className="hover-line">
            view diff ⤢
          </button>
        )}
      </span>
    </div>
  )
}, (prev, next) => prev.call === next.call && prev.lane === next.lane && prev.focused === next.focused)

// ---------------------------------------------------------------------------
// Styling by status. Each is a small lookup over ToolCallStatus / focus, kept
// out of the JSX so the row's own render says what a row is, not how its
// Tailwind classes are assembled.
// ---------------------------------------------------------------------------

function rowClassName(lane: Lane, pending: boolean, running: boolean, focused: boolean): string {
  const indent = lane === 'child' ? 'flex pb-[14px]' : 'flex pb-[22px]'
  // In-progress tool calls read orange/yellow, like pending-approval rows —
  // green is not in play for an in-progress tool call.
  const tone = pending || running ? 'text-warn' : focused ? 'text-ink' : 'text-dim hover:text-mute'
  return `${indent} group toolrow-group w-full items-start rounded-[6px] py-1.5 text-left text-[13px] leading-[1.5] transition-colors cursor-pointer ${tone}`
}

/** The rail dot: error and dismissed are red, running pulses orange, anything else is the idle outline. */
export function markerClass(status: ToolCallStatus): string {
  if (status === 'error' || status === 'dismissed') return 'bg-danger'
  if (status === 'running') return 'bg-warn animate-pulse'
  return 'bg-dim border-info'
}
