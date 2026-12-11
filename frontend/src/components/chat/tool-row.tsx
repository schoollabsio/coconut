import { memo } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faArrowRight } from '@fortawesome/free-solid-svg-icons'
import { RailMarker } from './rail-marker'
import type { ToolCall, ToolCallStatus } from '../../protocol'
import { store } from '../../store'

type Lane = 'main' | 'child'

type ToolRowProps = {
  railKey: string
  call: ToolCall
  lane: Lane
  focused: boolean
}

/** The why line plus numbered steps beneath it. Kept out of ToolRow so the row
 *  stays under the complexity cap; the dimming/hover logic matches the why line
 *  so the block reads as one. */
function WhyAndSteps({ why, steps }: { why?: string; steps?: string[] }) {
  if (!why && !(steps && steps.length > 0)) return null
  const rowClass =
    'flex items-center gap-1 truncate ml-1 italic text-xs leading-[1.4] text-faint opacity-70 transition-opacity group-hover:opacity-100'
  const arrow = (
    <FontAwesomeIcon icon={faArrowRight} className="inline-block shrink-0" style={{ width: 10, height: 10 }} aria-hidden="true" />
  )
  return (
    <>
      {why && (
        <span className={rowClass}>
          {arrow}
          <span className="truncate">{why}</span>
        </span>
      )}
      {steps && steps.length > 0 && (
        <span className="mt-0.5 block flex flex-col gap-0.5 ml-[18px]">
          {steps.map((step, i) => (
            <span key={i} className="flex items-center gap-1 truncate not-italic text-xs leading-[1.4] text-faint opacity-70 transition-opacity group-hover:opacity-100">
              <span className="w-3 shrink-0 text-center font-mono text-[10px] leading-none opacity-90">{i + 1}.</span>
              <span className="truncate">{step}</span>
            </span>
          ))}
        </span>
      )}
    </>
  )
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
      className={rowClassName(lane, pending, focused)}
    >
      {lane === 'child' && <div className="w-[10px] shrink-0" />}
      <RailMarker
        railKey={railKey}
        spanClassName={`relative z-10 h-[10px] w-[10px] rounded-full ${markerClass(call.status)}`}
      />
      <span className={`min-w-0 flex-1 ml-1.5 ${pending ? '' : 'opacity-90'}`}>
        {displayText && (
          <span className="block truncate font-medium min-w-0">{displayText}</span>
        )}
        <WhyAndSteps why={call.why} steps={call.steps} />
        {showDiffLink && (
          <button type="button" onClick={viewDiff} className="hover-line">
            view diff ⤢
          </button>
        )}
      </span>
      {call.tool === 'show_content' && (
        <button
          type="button"
          onClick={() => store.setContentModalOpen(true)}
          className="shrink-0 rounded-md border border-line px-2 py-0.5 text-xs text-mute hover:text-ink hover:border-linestrong transition-colors"
        >
          View
        </button>
      )}
    </div>
  )
}, (prev, next) => prev.call === next.call && prev.lane === next.lane && prev.focused === next.focused)

// ---------------------------------------------------------------------------
// Styling by status. Each is a small lookup over ToolCallStatus / focus, kept
// out of the JSX so the row's own render says what a row is, not how its
// Tailwind classes are assembled.
// ---------------------------------------------------------------------------

function rowClassName(lane: Lane, pending: boolean, focused: boolean): string {
  const indent = lane === 'child' ? 'flex pb-[14px]' : 'flex pb-[22px]'
  const tone = pending ? 'text-warn' : focused ? 'text-ink' : 'text-dim hover:text-mute'
  return `${indent} group toolrow-group w-full items-start rounded-[6px] py-1.5 text-left text-sm leading-body transition-colors cursor-pointer ${tone}`
}

/** The rail dot: error and dismissed are red, running pulses orange, anything
  else is the idle outline. Green is reserved for chat-response markers, so the
  in-progress tool dot uses the warn (husk/orange) token instead. */
export function markerClass(status: ToolCallStatus): string {
  if (status === 'error' || status === 'dismissed') return 'bg-danger'
  if (status === 'running') return 'bg-warn animate-pulse'
  return 'bg-dim border-info'
}
