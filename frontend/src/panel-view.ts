import type { ContentDoc, ToolCall } from './protocol'
import type { DiffPin } from './store-state'

/** What the content modal shows, by precedence:
 *
 *  1. an explicitly focused tool call (clicked in chat)
 *  2. a user-pinned diff view (from a "view diff ⤢" link)
 *  3. user-pinned content (picked from the library dropdown)
 *  4. the latest content
 *  5. empty
 *
 *  Approvals are not panel views — they live in the chat timeline.
 */
export type PanelView =
  | { kind: 'tool'; call: ToolCall }
  | { kind: 'diff'; pin: DiffPin }
  | { kind: 'content'; doc: ContentDoc }
  | { kind: 'empty' }

export function resolvePanelView(s: {
  focusedToolCallId: string | null
  diffPin: DiffPin | null
  contentPinned: boolean
  content: ContentDoc | null
  toolCalls: ToolCall[]
}): PanelView {
  if (s.focusedToolCallId) {
    const c = s.toolCalls.find((x) => x.id === s.focusedToolCallId)
    if (c) return { kind: 'tool', call: c }
  }
  if (s.diffPin) return { kind: 'diff', pin: s.diffPin }
  if (s.contentPinned && s.content) return { kind: 'content', doc: s.content }
  if (s.content) return { kind: 'content', doc: s.content }
  return { kind: 'empty' }
}
