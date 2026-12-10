import { describe, expect, it } from 'vitest'
import { buildTimeline } from '../timeline'
import { buildRailRows, type RenderRow } from './chat/chat-utils'
import type { ChatMessage } from '../protocol'

const user = (id: string, seq: number, text: string): ChatMessage => ({ id, seq, role: 'user', text })
const assistant = (id: string, seq: number, text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  seq,
  role: 'assistant',
  text,
  ...extra,
})

describe('buildRailRows', () => {
  it('keeps every non-user row keyed consistently for rail measurement', () => {
    const timeline = buildTimeline(
      [
        user('u1', 1, 'hi'),
        assistant('a1', 2, '', { thinking: 'pondering', thinkingDone: true, thinkingMs: 1200 }),
        assistant('a2', 3, 'answer'),
      ],
      [],
    )

    const rows = buildRailRows(timeline, new Set())
    const keyed = rows.filter(
      (row): row is Exclude<RenderRow, { kind: 'user' }> => row.kind !== 'user',
    )

    expect(keyed.map((row) => row.railKey)).toEqual(keyed.map((row) => row.key))
    expect(keyed.find((row) => row.kind === 'thinking-group')?.railKey).toBe('a1-think')
    expect(keyed.find((row) => row.kind === 'thinking-para')?.railKey).toBe('a1-think-p0')
    expect(keyed.find((row) => row.kind === 'text')?.railKey).toBe('a2')
  })

  it('marks only the last paragraph of a live thinking group as live', () => {
    const timeline = buildTimeline(
      [assistant('a1', 2, '', { thinking: 'para one\n\npara two\n\npara three', thinkingDone: false })],
      [],
    )

    const rows = buildRailRows(timeline, new Set())
    const paras = rows.filter((row) => row.kind === 'thinking-para')

    expect(paras.map((row) => (row.kind === 'thinking-para' ? row.paragraph : null))).toEqual(['para one', 'para two', 'para three'])
    expect(paras.map((row) => (row.kind === 'thinking-para' ? row.isLive : null))).toEqual([false, false, true])
  })

  it('marks no paragraph live once thinking is done', () => {
    const timeline = buildTimeline(
      [assistant('a1', 2, '', { thinking: 'para one\n\npara two', thinkingDone: true, thinkingMs: 1200 })],
      [],
    )

    const rows = buildRailRows(timeline, new Set())
    const paras = rows.filter((row) => row.kind === 'thinking-para')

    expect(paras.map((row) => (row.kind === 'thinking-para' ? row.isLive : null))).toEqual([false, false])
  })

  it('collapses older thinking groups by default, keeping only the newest open', () => {
    const timeline = buildTimeline(
      [
        assistant('a1', 1, '', { thinking: 'first trace', thinkingDone: true, thinkingMs: 500 }),
        assistant('a2', 2, '', { thinking: 'second trace', thinkingDone: true, thinkingMs: 500 }),
      ],
      [],
    )

    const rows = buildRailRows(timeline, new Set())
    const groups = rows.filter((row) => row.kind === 'thinking-group')
    const paras = rows.filter((row) => row.kind === 'thinking-para')

    expect(groups.map((row) => row.key)).toEqual(['a1-think', 'a2-think'])
    expect(groups.map((row) => (row.kind === 'thinking-group' ? row.expanded : null))).toEqual([false, true])
    expect(paras.map((row) => (row.kind === 'thinking-para' ? row.parentKey : null))).toEqual(['a2-think'])
  })

  it('expands an older thinking group that was toggled open', () => {
    const timeline = buildTimeline(
      [
        assistant('a1', 1, '', { thinking: 'first trace', thinkingDone: true, thinkingMs: 500 }),
        assistant('a2', 2, '', { thinking: 'second trace', thinkingDone: true, thinkingMs: 500 }),
      ],
      [],
    )

    const rows = buildRailRows(timeline, new Set(['a1-think']))
    const groups = rows.filter((row) => row.kind === 'thinking-group')
    const paras = rows.filter((row) => row.kind === 'thinking-para')

    expect(groups.map((row) => (row.kind === 'thinking-group' ? row.expanded : null))).toEqual([true, true])
    expect(paras.map((row) => (row.kind === 'thinking-para' ? row.parentKey : null))).toEqual(['a1-think', 'a2-think'])
  })
})
