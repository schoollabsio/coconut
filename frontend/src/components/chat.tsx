import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BackendClient } from '../backend'
import { Cmd } from '../protocol'
import { useUIState } from '../store'
import { dismissPendingApprovals } from '../approval-actions'
import { buildTimeline } from '../timeline'
import { buildRailPaths, type RailMeasure, type RailPath } from '../rail-geometry'
import { ChatForm } from './chat/chat-form'
import { ChatList } from './chat/chat-list'
import { buildRailRows, type RenderRow } from './chat/chat-utils'
import { useTailFollow } from './chat/use-tail-follow'

/** Distance from the bottom treated as "still at the tail" — a tolerance for the
 *  user's own scrolling, not a detach trigger (streaming invalidates distance). */
const FOLLOW_THRESHOLD_PX = 120

export function Chat({ client, onOpenContent }: { client: BackendClient; onOpenContent: () => void }) {
  const messages = useUIState((s) => s.agent.messages)
  const toolCalls = useUIState((s) => s.agent.toolCalls)
  const status = useUIState((s) => s.agent.status)
  const pendingApprovals = useUIState((s) => s.pendingApprovals)
  const focusedApprovalId = useUIState((s) => s.focusedApprovalId)
  const focusedToolCallId = useUIState((s) => s.focusedToolCallId)
  const expandedGroups = useUIState((s) => s.expandedGroups)
  const busy = status !== 'idle' && status !== 'error'
  // A show_content call no longer auto-opens the panel: surface a button that
  // pulls the referenced content into the content modal instead.
  const latestTool = toolCalls[toolCalls.length - 1]
  const showContentAvailable = latestTool?.tool === 'show_content' && latestTool.status !== 'pending_approval'

  const timeline = useMemo(() => buildTimeline(messages, toolCalls), [messages, toolCalls])
  const lastMsg = messages[messages.length - 1]
  const hasLiveThinking = timeline.some((entry) => entry.kind === 'thinking' && !entry.message.thinkingDone)
  // A tool call that is actually running owns the rail (its own row), so the
  // generic "Generating…" placeholder must not also render for it.
  const hasRunningTool = toolCalls.some((call) => call.status === 'running')
  const showBusy = busy && !lastMsg?.streaming && !hasLiveThinking
  // The placeholder row is the plain generating case. The approval-wait case
  // keeps its own flat hint instead.
  const plainBusy = showBusy && status !== 'awaiting_tool_approval' && !hasRunningTool
  const railRows = useMemo<RenderRow[]>(() => {
    const rows = buildRailRows(timeline, expandedGroups)
    return plainBusy ? [...rows, { kind: 'busy', key: 'busy', railKey: 'busy' }] : rows
  }, [timeline, expandedGroups, plainBusy])
  const approvalById = useMemo(() => new Map(pendingApprovals.map((a) => [a.id, a])), [pendingApprovals])
  const latestUserId = useMemo(() => {
    for (let i = railRows.length - 1; i >= 0; i--) {
      const row = railRows[i]
      if (row.kind === 'user') return row.key
    }
    return null
  }, [railRows])

  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [railPaths, setRailPaths] = useState<RailPath[]>([])
  const railSigRef = useRef<string>('')
  const [draft, setDraft] = useState<string>('')

  // Rail bullets are positioned by the rows themselves, so the connector
  // geometry has to be measured from the DOM after layout.
  const measureRail = useCallback(() => {
    const root = contentRef.current
    if (!root) return
    const rootRect = root.getBoundingClientRect()
    const positions: Record<string, RailMeasure> = {}

    root.querySelectorAll<HTMLElement>('[data-rail-key]').forEach((el) => {
      const key = el.dataset.railKey
      if (!key) return
      const rect = el.getBoundingClientRect()
      positions[key] = {
        x: rect.left - rootRect.left + rect.width / 2,
        top: rect.top - rootRect.top,
        bottom: rect.bottom - rootRect.top,
      }
    })

    const next = buildRailPaths(railRows, positions)
    const sig = next.map((p) => `${p.kind}:${p.d}`).join('|')
    if (sig !== railSigRef.current) {
      railSigRef.current = sig
      setRailPaths(next)
    }
  }, [railRows])

  useLayoutEffect(() => {
    measureRail()
    // Measure the inner box, not the outer container: the outer one is floored
    // at min-h-full, so a short chat growing inside it never triggers the observer.
    const body = bodyRef.current
    if (!body || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => measureRail())
    ro.observe(body)
    return () => ro.disconnect()
  }, [measureRail])

  // FadingTail appends chunks post-paint; re-measure once the commit has settled
  // so the overlay reflects the final positions. Idempotent (railSigRef dedupes).
  useEffect(() => {
    const id = requestAnimationFrame(() => measureRail())
    return () => cancelAnimationFrame(id)
  }, [measureRail])

  const pendingPinRef = useRef(false)
  const pinnedUserIdRef = useRef<string | null>(null)
  // The timeline follows the tail while we own it; scrolling up detaches until the
  // user comes back down. The slack is generous because a prompt pinned at the top
  // deliberately leaves the tail off-screen, and because neither live scroller lets
  // scroll anchoring write scrollTop beside us (see ChatList).
  const { onScroll, detach } = useTailFollow(scrollRef, contentRef, { slackPx: FOLLOW_THRESHOLD_PX })

  // Re-pin the newest prompt to the top of the viewport once, right after it
  // lands, so the answer grows downward instead of pushing the question away.
  // Ours deliberately steps off the tail, hence detach().
  useLayoutEffect(() => {
    if (!pendingPinRef.current || !latestUserId || latestUserId === pinnedUserIdRef.current) return
    const scroller = scrollRef.current
    const row = contentRef.current?.querySelector<HTMLElement>(`[data-user-row-id="${latestUserId}"]`)
    if (!scroller || !row) return
    scroller.scrollTop = row.offsetTop
    detach()
    pendingPinRef.current = false
    pinnedUserIdRef.current = latestUserId
  }, [latestUserId, detach])

  const send = async () => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    pendingPinRef.current = true
    detach()
    await dismissPendingApprovals(client, pendingApprovals)
    const resp = await client.command(Cmd.AgentStart, { prompt: text })
    if (!resp.ok) {
      pendingPinRef.current = false
      console.error('agent.start failed', resp.error)
    }
  }

  const cancel = () => {
    void client.command(Cmd.AgentCancel, {})
  }

  return (
    <>
      <ChatList
        client={client}
        railRows={railRows}
        railPaths={railPaths}
        latestUserId={latestUserId}
        focusedApprovalId={focusedApprovalId}
        focusedToolCallId={focusedToolCallId}
        approvalById={approvalById}
        showApprovalHint={showBusy && status === 'awaiting_tool_approval'}
        scrollRef={scrollRef}
        contentRef={contentRef}
        bodyRef={bodyRef}
        onScroll={onScroll}
      />
      {showContentAvailable && (
        <button
          type="button"
          onClick={onOpenContent}
          className="no-drag flex items-center gap-2 w-full mx-auto px-2 py-1.5 text-sm text-dim hover:text-ink hover:bg-surface2 rounded-md transition-colors"
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
          </svg>
          View content
        </button>
      )}
      <ChatForm draft={draft} setDraft={setDraft} busy={busy} onSend={send} onCancel={cancel} />
    </>
  )
}

