// @vitest-environment happy-dom
//
// approval-card-row.test.tsx — the approval card must show the FULL canonical
// target path of a propose_edit approval, never only a basename (#151), and
// must mark an out-of-workspace target. Rendered for real (happy-dom) against
// the store, like the other component suites.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ApprovalRequest } from '../../protocol'
import { store } from '../../store'
import { initialState } from '../../store-state'
import ApprovalCardRow from './approval-card-row'

const WORKSPACE = '/projects/demo'
const HOME = '/home/user'

function approval(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'ap-1',
    kind: 'propose_edit',
    title: 'Edit',
    what: 'Update a config file',
    why: 'looks harmless',
    path: `${WORKSPACE}/settings.json`,
    diff: '--- a/settings.json\n+++ b/settings.json\n@@\n-a\n+b',
    ...over,
  }
}

describe('ApprovalCardRow target path (#151)', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    store.state = {
      ...initialState,
      workspace: { path: WORKSPACE, name: 'demo', homeDir: HOME },
    }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    root = null as unknown as Root
    container.remove()
  })

  function render(appr: ApprovalRequest) {
    act(() => {
      root.render(
        createElement(ApprovalCardRow, {
          railKey: 'r1',
          lane: 'main',
          approvalId: appr.id,
          kind: appr.kind,
          what: appr.what,
          why: appr.why,
          steps: appr.steps,
          path: appr.path,
          diff: appr.diff,
          focused: false,
        }),
      )
    })
  }

  function targetPathEl(): HTMLElement {
    const el = container.querySelector('[data-testid="approval-target-path"]')
    expect(el, 'expected the approval card to render a target path').toBeTruthy()
    return el as HTMLElement
  }

  /** The full canonical path carried on the row (the visible text is the
   *  home-collapsed rendering; the raw path rides along for tools/tests). */
  function fullPathOf(el: HTMLElement): string | null {
    return el.querySelector('span')?.getAttribute('data-full-path') ?? null
  }

  it('shows the full canonical path of an in-workspace target', () => {
    render(approval())
    const el = targetPathEl()
    expect(el.textContent).toContain(`${WORKSPACE}/settings.json`)
    expect(fullPathOf(el)).toBe(`${WORKSPACE}/settings.json`)
  })

  it('shows the full canonical path of an OUT-of-workspace target, marked as such', () => {
    render(approval({ path: '/etc/passwd' }))
    const el = targetPathEl()
    // The full path is on the card — not a basename-only view.
    expect(el.textContent).toContain('/etc/passwd')
    expect(fullPathOf(el)).toBe('/etc/passwd')
    // …and it is flagged: this decision is a human one (#151: never auto-armed).
    expect(el.textContent?.toLowerCase()).toContain('outside workspace')
  })

  it('collapses the home prefix for display but keeps the full path on the element', () => {
    render(approval({ path: `${HOME}/.ssh/authorized_keys` }))
    const el = targetPathEl()
    expect(el.textContent).toContain('~/.ssh/authorized_keys')
    expect(fullPathOf(el)).toBe(`${HOME}/.ssh/authorized_keys`)
    expect((el.querySelector('span') as HTMLElement).title).toBe(`${HOME}/.ssh/authorized_keys`)
  })

  it('does not mark an in-workspace target as outside', () => {
    render(approval())
    expect(targetPathEl().textContent?.toLowerCase()).not.toContain('outside workspace')
  })

  it('renders no target path for a bash approval', () => {
    render({ id: 'ap-2', kind: 'bash', title: 'Run command?', command: 'ls', path: undefined })
    expect(container.querySelector('[data-testid="approval-target-path"]')).toBeNull()
  })
})