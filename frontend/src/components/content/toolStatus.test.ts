import { describe, expect, it } from 'vitest'
import { toolStatusDotClass } from './toolStatus'
import type { ToolCall } from '../../protocol'

const call = (status: ToolCall['status']): ToolCall => ({ id: 'c1', tool: 'run', label: 'x', status })

describe('toolStatusDotClass', () => {
  it('is orange and pulsing for an in-progress tool call', () => {
    expect(toolStatusDotClass(call('running'))).toBe('bg-warn animate-pulse')
  })

  it('is red for error and dismissed', () => {
    expect(toolStatusDotClass(call('error'))).toBe('bg-danger')
    expect(toolStatusDotClass(call('dismissed'))).toBe('bg-danger')
  })

  it('keeps done green', () => {
    expect(toolStatusDotClass(call('done'))).toBe('bg-ok')
  })

  it('keeps pending_approval orange and pulsing', () => {
    expect(toolStatusDotClass(call('pending_approval'))).toBe('bg-warn animate-pulse')
  })

})
