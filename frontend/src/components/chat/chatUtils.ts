import type { TimelineEntry } from '../../timeline'
import type { ToolCallGroup } from '../../toolGrouping'
import type { AgentStatus, ChatMessage, ToolCall } from '../../protocol'

export type RenderRow =
  | { kind: 'user'; key: string; message: ChatMessage }
  | { kind: 'thinking-group'; key: string; railKey: string; message: ChatMessage; expanded: boolean }
  | { kind: 'text'; key: string; railKey: string; message: ChatMessage }
  | { kind: 'tool'; key: string; railKey: string; call: ToolCall; lane: 'main' | 'child' }
  | { kind: 'group'; key: string; railKey: string; group: ToolCallGroup; expanded: boolean }
  | { kind: 'group-tool'; key: string; railKey: string; call: ToolCall; parentKey: string }
  | { kind: 'thinking-para'; key: string; railKey: string; parentKey: string; paragraph: string; isLive: boolean }
  | { kind: 'busy'; key: string; railKey: string }

type GroupEntry = Extract<TimelineEntry, { kind: 'group' }>
type ThinkingEntry = Extract<TimelineEntry, { kind: 'thinking' }>
type FlatEntry = Exclude<TimelineEntry, { kind: 'group' } | { kind: 'thinking' }>

/** Build the rows to render, unfolding an expanded group into its children. */
export function buildRailRows(timeline: TimelineEntry[], expandedGroups: Set<string>): RenderRow[] {
  const groups = timeline.filter((entry): entry is GroupEntry => entry.kind === 'group')
  const indexByKey = new Map<string, number>(groups.map((group, index) => [group.key, index]))
  const thinking = timeline.filter((entry): entry is ThinkingEntry => entry.kind === 'thinking')
  const thinkingIndexByKey = new Map<string, number>(thinking.map((entry, index) => [entry.key, index]))
  const rows: RenderRow[] = []

  for (const entry of timeline) {
    if (entry.kind === 'group') {
      pushGroupRows(rows, entry, expandedGroups, indexByKey, groups.length)
      continue
    }
    if (entry.kind === 'thinking') {
      pushThinkingRows(rows, entry, expandedGroups, thinkingIndexByKey, thinking.length)
      continue
    }
    rows.push(toFlatRow(entry))
  }

  return rows
}

function pushGroupRows(
  rows: RenderRow[],
  entry: GroupEntry,
  expandedGroups: Set<string>,
  indexByKey: Map<string, number>,
  groupCount: number,
): void {
  // The newest group stays open even when never toggled, so the live run's
  // children are visible without a click.
  const expanded = expandedGroups.has(entry.group.key) || indexByKey.get(entry.key) === groupCount - 1
  rows.push({ kind: 'group', key: entry.key, railKey: entry.key, group: entry.group, expanded })
  if (!expanded) return
  for (const call of entry.group.toolCalls) {
    rows.push({ kind: 'group-tool', key: call.id, railKey: call.id, call, parentKey: entry.group.key })
  }
}

function pushThinkingRows(
  rows: RenderRow[],
  entry: ThinkingEntry,
  expandedGroups: Set<string>,
  thinkingIndexByKey: Map<string, number>,
  thinkingCount: number,
): void {
  // Collapsed by default, like a tool group: the newest thinking entry stays open
  // so the live run's trace stays visible without a click.
  const expanded = expandedGroups.has(entry.key) || thinkingIndexByKey.get(entry.key) === thinkingCount - 1
  rows.push({ kind: 'thinking-group', key: entry.key, railKey: entry.key, message: entry.message, expanded })
  if (!expanded) return
  const paragraphs = splitParagraphs(entry.message.thinking ?? '')
  if (paragraphs.length === 0) return
  const isLive = entry.message.thinkingDone !== true
  for (let i = 0; i < paragraphs.length; i++) {
    rows.push({
      kind: 'thinking-para',
      key: `${entry.key}-p${i}`,
      railKey: `${entry.key}-p${i}`,
      parentKey: entry.key,
      paragraph: paragraphs[i],
      isLive: isLive && i === paragraphs.length - 1,
    })
  }
}

/** The thinking text split at double newlines into paragraphs. Single newlines
 *  stay inside a paragraph; empty paragraphs are dropped. */
export function splitParagraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0)
}

function toFlatRow(entry: FlatEntry): RenderRow {
  switch (entry.kind) {
    case 'user':
      return { kind: 'user', key: entry.key, message: entry.message }
    case 'text':
      return { kind: 'text', key: entry.key, railKey: entry.key, message: entry.message }
    case 'tool':
      return { kind: 'tool', key: entry.key, railKey: entry.key, call: entry.call, lane: 'main' }
  }
}

export function sameGroup(a: ToolCallGroup, b: ToolCallGroup): boolean {
  return (
    a.key === b.key &&
    a.label === b.label &&
    a.grouper === b.grouper &&
    a.toolCalls.length === b.toolCalls.length &&
    a.toolCalls.every((call, index) => call === b.toolCalls[index])
  )
}

/**
 * Should the plain "Generating…" placeholder row be appended while the agent
 * is busy? That row is the plain generating case only. It must not appear over
 * an approval wait — the approval card carries the state — or over a running
 * tool call — the in-progress tool row carries it.
 */
export function shouldShowGeneratingRow(status: AgentStatus): boolean {
  return status !== 'awaiting_tool_approval' && status !== 'running_tool'
}

export function isNearBottom(scrollHeight: number, scrollTop: number, clientHeight: number, thresholdPx = 24): boolean {
  return scrollHeight - scrollTop - clientHeight < thresholdPx
}

function formatThinkingDuration(ms: number): string {
  const secs = Math.round(ms / 1000)
  if (secs < 60) return `${secs} ${secs === 1 ? 'second' : 'seconds'}`
  const minutes = Math.floor(secs / 60)
  const remaining = secs % 60
  const minutesLabel = `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
  if (remaining === 0) return minutesLabel
  return `${minutesLabel} ${remaining} ${remaining === 1 ? 'second' : 'seconds'}`
}

export { formatThinkingDuration }

// MemoMarkdown is a component; we'll keep it in the main Chat component for now.
