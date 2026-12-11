import { RailMarker } from './rail-marker'

/** Placeholder rail row shown while the agent is generating: a pulsing gray node
 *  marking where the next message will land. */
export default function BusyRow({ railKey }: { railKey: string }) {
  return (
    <div className="grid grid-cols-[20px_1fr] gap-x-1.5 pb-[22px] text-sm leading-[1.5]">
      <RailMarker
        railKey={railKey}
        spanClassName="relative z-10 h-[10px] w-[10px] rounded-full border-2 border-dim bg-dim busy-pulse"
      />
      <span className="min-w-0 italic text-dim">
        Generating<span className="ellipsis" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>
      </span>
    </div>
  )
}
