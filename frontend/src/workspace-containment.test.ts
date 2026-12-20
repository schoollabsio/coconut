import { describe, expect, it } from 'vitest'
import { isContainedInWorkspace, mayAutoApprove } from './workspace-containment'

describe('isContainedInWorkspace', () => {
  it('contains the workspace root and anything strictly inside it', () => {
    expect(isContainedInWorkspace('/ws', '/ws')).toBe(true)
    expect(isContainedInWorkspace('/ws/file.txt', '/ws')).toBe(true)
    expect(isContainedInWorkspace('/ws/sub/deep/file.txt', '/ws')).toBe(true)
  })

  it('does not contain siblings, parents, or look-alike prefixes', () => {
    expect(isContainedInWorkspace('/workshop/ws/file.txt', '/ws')).toBe(false)
    expect(isContainedInWorkspace('/ws-other/file.txt', '/ws')).toBe(false)
    expect(isContainedInWorkspace('/etc/passwd', '/ws')).toBe(false)
    expect(isContainedInWorkspace('/', '/ws')).toBe(false)
  })

  it('handles a trailing separator on the workspace root', () => {
    expect(isContainedInWorkspace('/ws/file.txt', '/ws/')).toBe(true)
    expect(isContainedInWorkspace('/workshop/x', '/ws/')).toBe(false)
  })

  it('fails closed: a missing target or unknown workspace is not contained', () => {
    expect(isContainedInWorkspace(undefined, '/ws')).toBe(false)
    expect(isContainedInWorkspace('', '/ws')).toBe(false)
    expect(isContainedInWorkspace('/ws/file.txt', undefined)).toBe(false)
    expect(isContainedInWorkspace('/ws/file.txt', '')).toBe(false)
  })

  it('treats a filesystem-root workspace as containing everything absolute', () => {
    expect(isContainedInWorkspace('/etc/passwd', '/')).toBe(true)
  })
})

describe('mayAutoApprove', () => {
  it('arms bash approvals regardless of path', () => {
    expect(mayAutoApprove({ kind: 'bash' }, '/ws')).toBe(true)
    expect(mayAutoApprove({ kind: 'bash' }, undefined)).toBe(true)
  })

  it('arms in-workspace propose_edit approvals', () => {
    expect(mayAutoApprove({ kind: 'propose_edit', path: '/ws/a.ts' }, '/ws')).toBe(true)
  })

  it('never arms out-of-workspace propose_edit approvals', () => {
    expect(mayAutoApprove({ kind: 'propose_edit', path: '/etc/passwd' }, '/ws')).toBe(false)
    expect(mayAutoApprove({ kind: 'propose_edit', path: '/workshop/ws/a' }, '/ws')).toBe(false)
  })

  it('fails closed on unclassifiable targets', () => {
    expect(mayAutoApprove({ kind: 'propose_edit', path: 'relative/a.ts' }, '/ws')).toBe(false) // relative: not provably inside
    expect(mayAutoApprove({ kind: 'propose_edit' }, '/ws')).toBe(false) // no path at all
    expect(mayAutoApprove({ kind: 'propose_edit', path: '/ws/a.ts' }, undefined)).toBe(false) // workspace unknown
  })
})