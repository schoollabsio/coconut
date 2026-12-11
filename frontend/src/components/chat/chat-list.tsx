import { RailOverlay } from './rail-overlay'
import { CompactionRail } from './compaction-rail'
import BusyRow from './busy-row'
import UserRow from './user-row'
import ThinkingRow from './thinking-row'
import ThinkingParagraphRow from './thinking-paragraph-row'
import TextRow from './text-row'
import ToolRow from './tool-row'
import ApprovalCardRow from './approval-card-row'
import GroupRow from './group-row'
import type { RenderRow } from './chat-utils'
import type { RailPath } from '../../rail-geometry'
import type { BackendClient } from '../../backend'
import type { ApprovalRequest, ToolCall } from '../../protocol'

type Lane = 'main' | 'child'

/** Per-render context threaded to every row, so the list body stays a plain map. */
type RowContext = {
  client: BackendClient
  approvalById: Map<string, ApprovalRequest>
  focusedApprovalId: string | null
  focusedToolCallId: string | null
  latestUserId: string | null
}

interface ChatListProps extends RowContext {
  railRows: RenderRow[]
  railPaths: RailPath[]
  showApprovalHint: boolean
  scrollRef: React.RefObject<HTMLDivElement>
  contentRef: React.RefObject<HTMLDivElement>
  bodyRef: React.RefObject<HTMLDivElement>
  onScroll: (event: React.UIEvent<HTMLDivElement>) => void
}

/**
 * A tool call: an inline approval card while it awaits a decision, a compact
 * row otherwise. Covers top-level calls and the children of an expanded group.
 */
function CallRow({ call, railKey, lane, ctx }: { call: ToolCall; railKey: string; lane: Lane; ctx: RowContext }) {
  const approval = call.approvalId ? ctx.approvalById.get(call.approvalId) : undefined
  if (call.status === 'pending_approval' && approval) {
    return (
      <ApprovalCardRow
        railKey={railKey}
        lane={lane}
        approvalId={approval.id}
        kind={approval.kind}
        what={approval.what || approval.title}
        why={approval.why}
        command={approval.command}
        steps={approval.steps}
        path={approval.path}
        diff={approval.diff}
        focused={ctx.focusedApprovalId === approval.id}
        client={ctx.client}
      />
    )
  }
  return <ToolRow railKey={railKey} call={call} lane={lane} focused={ctx.focusedToolCallId === call.id} />
}

function RailRowItem({ row, ctx }: { row: RenderRow; ctx: RowContext }) {
  switch (row.kind) {
    case 'user':
      return <UserRow message={row.message} sticky={row.key === ctx.latestUserId} />
    case 'thinking-group':
      return <ThinkingRow railKey={row.railKey} message={row.message} expanded={row.expanded} />
    case 'thinking-para':
      return <ThinkingParagraphRow railKey={row.railKey} paragraph={row.paragraph} isLive={row.isLive} />
    case 'text':
      return <TextRow railKey={row.railKey} message={row.message} />
    case 'tool':
      return <CallRow call={row.call} railKey={row.railKey} lane={row.lane} ctx={ctx} />
    case 'group':
      return <GroupRow railKey={row.railKey} group={row.group} expanded={row.expanded} />
    case 'group-tool':
      return <CallRow call={row.call} railKey={row.railKey} lane="child" ctx={ctx} />
    case 'busy':
      return <BusyRow railKey={row.railKey} />
  }
}

export function ChatList({
  railRows,
  railPaths,
  showApprovalHint,
  scrollRef,
  contentRef,
  bodyRef,
  onScroll,
  ...ctx
}: ChatListProps) {
  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      style={{ overflowAnchor: 'none' }}
      className="relative flex-1 min-h-0 overflow-y-auto pr-2 text-base select-text"
    >
      <CompactionRail />
      <div ref={contentRef} className="relative min-h-full">
        <RailOverlay rows={railRows} paths={railPaths} />
        <div ref={bodyRef} className="relative z-10 flex flex-col">
          {railRows.length === 0 && (
            <div className="px-2 pt-4 text-sm italic text-faint">No messages yet — ask the agent anything.</div>
          )}
          {railRows.map((row) => (
            <RailRowItem key={row.key} row={row} ctx={ctx} />
          ))}
          {showApprovalHint && (
            <span className="mt-1 text-sm italic text-dim subtle-pulse">waiting for your approval…</span>
          )}
        </div>
      </div>
    </div>
  )
}
