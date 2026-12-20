import { memo } from 'react'
import { RailMarker } from './rail-marker'
import { markerClass } from './tool-row'
import type { ToolCallGroup } from '../../tool-grouping'
import type { ToolCallStatus } from '../../protocol'
import { store } from '../../store'

type GroupRowProps = {
  railKey: string
  group: ToolCallGroup
  expanded: boolean
}

export default memo(function GroupRow({ railKey, group, expanded }: GroupRowProps) {
  const firstWhy = !expanded ? group.toolCalls.find((c) => c.why)?.why : undefined

  // A group has no single status, so derive a representative one from its
  // members: error/dismissed wins (red), else any running (pulse), else idle.
  function groupStatus(): ToolCallStatus {
    const statuses = group.toolCalls.map((c) => c.status)
    if (statuses.some((s) => s === 'error' || s === 'dismissed')) return 'error'
    if (statuses.some((s) => s === 'running')) return 'running'
    return 'done'
  }
  return (
    <button
      type="button"
      onClick={() => store.toggleGroup(group.key)}
      className={`grid w-full grid-cols-[20px_1fr] gap-x-1.5 rounded-[6px] text-left text-sm leading-snug transition-colors ${expanded ? 'pb-[14px]' : 'pb-[22px]'}`}
    >
      <RailMarker
        railKey={railKey}
        spanClassName={`relative z-10 flex h-[10px] w-[10px] items-center justify-center rounded-full ${markerClass(groupStatus())}`}
        spanStyle={{ transform: 'translateY(-4px)' }}
      >
        <span style={{ transform: 'translateY(-1px)' }} className="text-xs leading-none">{expanded ? '−' : '+'}</span>
      </RailMarker>
      <div className="min-w-0">
        <div className="flex items-baseline gap-2">
          <span className={`min-w-0 [overflow-wrap:anywhere] font-medium ${expanded ? 'text-ink' : 'italic text-dim'}`}>{group.label}</span>
          <span className="text-sm text-faint">{group.toolCalls.length} calls</span>
        </div>
        {firstWhy && <div className="truncate text-xs leading-snug italic text-faint">{firstWhy}</div>}
      </div>
    </button>
  )
}, (prev, next) => {
  const sameGroup = (a: ToolCallGroup, b: ToolCallGroup) => (
    a.key === b.key &&
    a.label === b.label &&
    a.grouper === b.grouper &&
    a.toolCalls.length === b.toolCalls.length &&
    a.toolCalls.every((call, index) => call === b.toolCalls[index])
  )
  return sameGroup(prev.group, next.group) && prev.expanded === next.expanded
})
