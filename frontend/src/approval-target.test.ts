/**
 * approval-target.test.ts — the workspace-containment classifier behind the
 * auto-approve arming gate (issue #151). Pure string checks: the backend
 * canonicalizes before the path reaches the wire, so only containment of the
 * canonical spelling is under test here.
 */
import { describe, expect, it } from 'vitest'
import { isOutOfWorkspaceTarget } from './approval-target'

const WS = '/home/user/project'

describe('isOutOfWorkspaceTarget', () => {
  it('classifies in-workspace canonical targets as inside', () => {
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit', path: WS }, WS)).toBe(false)
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit', path: `${WS}/src/app.ts` }, WS)).toBe(false)
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit', path: `${WS}/src` }, WS + '/')).toBe(false)
  })

  it('classifies out-of-workspace canonical targets as outside', () => {
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit', path: '/etc/passwd' }, WS)).toBe(true)
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit', path: '/home/user/outside.txt' }, WS)).toBe(true)
    // A sibling that merely shares the workspace's prefix text.
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit', path: '/home/user/project2/x.ts' }, WS)).toBe(true)
    // The parent directory of the workspace.
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit', path: '/home/user' }, WS)).toBe(true)
  })

  it('never classifies non-propose_edit approvals (nothing to contain)', () => {
    expect(isOutOfWorkspaceTarget({ kind: 'bash' }, WS)).toBe(false)
    expect(isOutOfWorkspaceTarget({ kind: 'bash', path: '/etc/passwd' }, WS)).toBe(false)
  })

  it('is undecided (false) without a workspace, a target path, or an absolute target', () => {
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit', path: '/etc/passwd' }, undefined)).toBe(false)
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit' }, WS)).toBe(false)
    // The wire carries the canonical ABSOLUTE path; a relative spelling is
    // unclassifiable and left alone rather than guessed at.
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit', path: 'a.ts' }, WS)).toBe(false)
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit', path: '../esc.ts' }, WS)).toBe(false)
  })

  it('handles a trailing separator and Windows separators on the workspace', () => {
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit', path: 'C:\\ws\\src\\a.ts' }, 'C:\\ws\\')).toBe(false)
    expect(isOutOfWorkspaceTarget({ kind: 'propose_edit', path: 'C:\\elsewhere\\a.ts' }, 'C:\\ws')).toBe(true)
  })
})
