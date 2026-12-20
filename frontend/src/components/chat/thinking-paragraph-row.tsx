import { memo } from 'react'
import { RailMarker } from './rail-marker'
import { FadingTail } from '../streaming-text'

type ThinkingParagraphRowProps = {
  railKey: string
  paragraph: string
  isLive: boolean
}

/**
 * One paragraph of a thinking trace: a tiny filled gray dot in the child lane,
 * with the paragraph's text. While live, the paragraph fades in per streamed
 * chunk (same per-token fade as the assistant text tail) and pulses; settled
 * paragraphs stay static.
 */
export default memo(function ThinkingParagraphRow({ railKey, paragraph, isLive }: ThinkingParagraphRowProps) {
  return (
    <div className="flex w-full items-start pb-[14px] text-sm leading-body">
      <div className="w-[10px] shrink-0" />
      <RailMarker
        railKey={railKey}
        spanClassName={`relative z-10 h-[7px] w-[7px] rounded-full bg-dim ${isLive ? 'animate-pulse' : ''}`}
      />
      {isLive ? (
        <FadingTail text={paragraph} className="ml-1.5 min-w-0 flex-1 italic text-dim" />
      ) : (
        <span className="ml-1.5 min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] italic text-dim">{paragraph}</span>
      )}
    </div>
  )
}, (prev, next) => prev.paragraph === next.paragraph && prev.isLive === next.isLive)
