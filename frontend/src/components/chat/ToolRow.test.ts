import { describe, expect, it } from 'vitest'
import { markerClass } from './ToolRow'

describe('markerClass', () => {
  it('is orange and pulsing for an in-progress tool call', () => {
    expect(markerClass('running')).toBe('bg-warn animate-pulse')
  })

  it('is red for error and dismissed', () => {
    expect(markerClass('error')).toBe('bg-danger')
    expect(markerClass('dismissed')).toBe('bg-danger')
  })

  it('is the idle outline otherwise (done / pending_approval)', () => {
    expect(markerClass('done')).toBe('bg-dim border-info')
    expect(markerClass('pending_approval')).toBe('bg-dim border-info')
  })
})
