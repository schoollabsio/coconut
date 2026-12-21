// @vitest-environment happy-dom
//
// approval-card-row.test.tsx — the approval card must show the FULL canonical
// target path of a propose_edit (issue #151): never basename-only, including
// while an auto-approve clock is running. Bash approvals carry no file target.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ApprovalCardRow from './approval-card-row'
import { store } from '../../store'
import { initialState } from '../../store-state'
import type { ApprovalRequest } from '../../protocol'

// Keep the test about the card itself; the Wails transport is stubbed.
vi.mock('../../backend', () => ({ BackendClient: class {} }))

const WS = '/var/data/project' // deliberately not under any home dir here
const HOME = '/home/tester'

function approval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'ap-1',
    kind: 'propose_edit',
    title: 'Edit x.ts',
    path: `${WS}/src/a.ts`,
    what: 'Update the handler',
    why: 'fixes the bug',
    steps: ['read the file', 'replace the handler'],
    diff: '--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new',
    ...overrides,
  }
}

function renderCard(app: ApprovalRequest, opts: { autoApproveOn?: boolean; running?: boolean } = {}) {
  store.state = {
    ...initialState,
    workspace: { path: WS, name: 'project', homeDir: HOME },
    pendingApprovals: [app],
    autoApprove: {
      on: opts.autoApproveOn ?? false,
      deadlines: opts.running ? { [app.id]: { mode: 'running', expiresAt: Date.now() + 30_000, totalMs: 30_000 } } : {},
    },
  }
  const root = createRoot(container)
  act(() => {
    root.render(
      createElement(ApprovalCardRow, {
        railKey: 'k1',
        lane: 'main',
        approvalId: app.id,
        kind: app.kind,
        what: app.what,
        why: app.why,
        command: app.command,
        steps: app.steps,
        path: app.path,
        diff: app.diff,
        focused: false,
      }),
    )
  })
  return root
}

let container: HTMLDivElement

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  store.state = { ...initialState }
  container = document.createElement('div')
  document.body.appendChild(container)
})

afterEach(() => {
  document.body.innerHTML = ''
  container.remove()
})

describe('ApprovalCardRow target path (issue #151)', () => {
  it('shows the full canonical target path, not just the basename', () => {
    const root = renderCard(approval())
    const shown = container.querySelector('[data-approval-path]')
    expect(shown, 'expected the target path row on the card').toBeTruthy()
    expect(shown!.textContent).toBe(`${WS}/src/a.ts`)
    // The untruncated raw path also rides in the tooltip.
    expect(shown!.closest('[title]')?.getAttribute('title')).toBe(`${WS}/src/a.ts`)
    root.unmount()
  })

  it('shows the path even while an auto-approve clock is running', () => {
    const root = renderCard(approval(), { autoApproveOn: true, running: true })
    const shown = container.querySelector('[data-approval-path]')
    expect(shown!.textContent).toBe(`${WS}/src/a.ts`)
    // …and the countdown badge is present alongside it (seconds label).
    expect(container.textContent).toContain('30s')
    root.unmount()
  })

  it('collapses a home-dir prefix the way the header workspace path does', () => {
    const app = approval({ path: `${HOME}/projects/x.ts` })
    const root = renderCard(app)
    expect(container.querySelector('[data-approval-path]')!.textContent).toBe('~/projects/x.ts')
    expect(container.querySelector('[data-approval-path]')!.closest('[title]')?.getAttribute('title')).toBe(`${HOME}/projects/x.ts`)
    root.unmount()
  })

  it('shows an out-of-workspace target in full — no basename disguise', () => {
    const app = approval({ path: '/etc/hosts', title: 'Edit hosts' })
    const root = renderCard(app)
    const shown = container.querySelector('[data-approval-path]')
    expect(shown!.textContent).toBe('/etc/hosts')
    // The basename-only title is not the approval surface: the card body
    // carries the full path regardless of what the title says.
    expect(container.textContent).not.toContain('>Edit hosts<')
    root.unmount()
  })

  it('renders no path row for a bash approval (no file target)', () => {
    const root = renderCard(approval({ kind: 'bash', path: undefined, command: 'rm -rf /' }))
    expect(container.querySelector('[data-approval-path]')).toBeNull()
    root.unmount()
  })
})
