import { describe, expect, it } from 'vitest'
import { splitParagraphs, formatThinkingDuration, shouldShowGeneratingRow } from './chatUtils'

describe('splitParagraphs', () => {
  it('splits on double newlines and keeps internal single newlines', () => {
    expect(splitParagraphs('para one\n\npara two\n\npara three')).toEqual(['para one', 'para two', 'para three'])
    expect(splitParagraphs('para one\nwith a line break\n\npara two')).toEqual(['para one\nwith a line break', 'para two'])
  })

  it('tolerates whitespace and collapses repeated empty lines', () => {
    expect(splitParagraphs('\n\n\npara one\n\n\n\npara two\n\n')).toEqual(['para one', 'para two'])
  })

  it('returns nothing for blank text', () => {
    expect(splitParagraphs('   \n\n  ')).toEqual([])
  })
})

describe('formatThinkingDuration', () => {
  it('keeps seconds under a minute', () => {
    expect(formatThinkingDuration(45_000)).toBe('45 seconds')
    expect(formatThinkingDuration(1_000)).toBe('1 second')
  })

  it('shows minutes and seconds past a minute', () => {
    expect(formatThinkingDuration(90_000)).toBe('1 minute 30 seconds')
    expect(formatThinkingDuration(61_000)).toBe('1 minute 1 second')
  })

  it('drops the seconds part on an exact minute', () => {
    expect(formatThinkingDuration(60_000)).toBe('1 minute')
    expect(formatThinkingDuration(120_000)).toBe('2 minutes')
  })
})

describe('shouldShowGeneratingRow', () => {
  it('stays off while a tool call is in flight — the in-progress tool row carries the state', () => {
    expect(shouldShowGeneratingRow('running_tool')).toBe(false)
  })

  it('stays off while waiting on an approval — the approval card carries the state', () => {
    expect(shouldShowGeneratingRow('awaiting_tool_approval')).toBe(false)
  })

  it('shows for the plain generating cases', () => {
    expect(shouldShowGeneratingRow('reasoning')).toBe(true)
    expect(shouldShowGeneratingRow('generating')).toBe(true)
  })
})
