// @vitest-environment happy-dom
//
// header.test.tsx — unit tests for the header strip (components/header.tsx).
// The header previously had no test coverage at all; the #106 "New window"
// button (openBlankWindow) shipped untested via the origin/main merge into
// the #126 CI branch. These tests pin the header's controls and their backend
// commands, including the fresh-window boot mode (WindowNewPayload.fresh).
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Cmd } from '../protocol'
import type { AgentSummary } from '../protocol'
import { store } from '../store'
import { initialState } from '../store-state'
import { Header } from './header'

// Keep the test about the header strip itself: the auth chip and the
// right-hand controls have their own suites; stub them to null here.
vi.mock('../backend', () => ({ BackendClient: class {} }))
vi.mock('../use-auth-status', () => ({ useAuthStatus: () => null }))
vi.mock('./provider-model-picker', () => ({ ProviderModelPicker: () => null }))
vi.mock('./auto-approve-toggle', () => ({ AutoApproveToggle: () => null }))

/** A BackendClient stub whose command() records every (name, payload) call
 *  and answers from a per-command response map (default: ok + empty payload). */
function makeClient(responses: Record<string, unknown> = {}) {
  const calls: Array<{ name: string; payload: unknown }> = []
  const command = vi.fn(async (name: string, payload?: unknown) => {
    calls.push({ name, payload })
    const resp = responses[name]
    return resp ?? { ok: true, payload: {} }
  })
  return { client: { command } as unknown as Parameters<typeof Header>[0]['client'], command, calls }
}

function buttonByLabel(label: string): HTMLButtonElement {
  const el = document.querySelector(`button[aria-label="${label}"]`)
  expect(el, `expected a button with aria-label="${label}"`).toBeTruthy()
  return el as HTMLButtonElement
}

describe('Header', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    store.state = { ...initialState }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    root = null as unknown as Root
    container.remove()
  })

  function render(client: Parameters<typeof Header>[0]['client']) {
    act(() => {
      root.render(createElement(Header, { client }))
    })
  }

  it('shows the store agent name and the choose-workspace empty state', () => {
    const { client } = makeClient()
    render(client)
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Agent name"]')
    expect(input?.value).toBe(initialState.agentName)
    // No workspace selected: the path button shows the empty-state copy.
    expect(container.textContent).toContain('choose workspace…')
  })

  it('shows the workspace path once a workspace is selected', () => {
    const { client } = makeClient()
    store.set({ workspace: { path: '/projects/coconut', name: 'coconut' } })
    render(client)
    expect(container.textContent).toContain('/projects/coconut')
  })

  it('New session button sends agent.reset', async () => {
    const { client, calls } = makeClient()
    render(client)
    await act(async () => {
      buttonByLabel('New session').click()
    })
    expect(calls).toContainEqual({ name: Cmd.AgentReset, payload: {} })
  })

  it('New window button opens a blank window (window.new with fresh: true)', async () => {
    // #106: the blank-window button must request a FRESH boot — no
    // workspace/agent selected (choose-workspace empty state in the sibling).
    const { client, calls } = makeClient()
    render(client)
    await act(async () => {
      buttonByLabel('New window').click()
    })
    expect(calls).toContainEqual({ name: Cmd.WindowNew, payload: { fresh: true } })
  })

  it('workspace button sends workspace.pick', async () => {
    const { client, calls } = makeClient()
    render(client)
    const pickButton = [...container.querySelectorAll('button')].find((b) =>
      b.title.startsWith('Choose a workspace folder'),
    )
    expect(pickButton).toBeTruthy()
    await act(async () => {
      pickButton?.click()
    })
    expect(calls).toContainEqual({ name: Cmd.WorkspacePick, payload: {} })
  })

  it('Agents and sessions button opens the picker with the listed agents', async () => {
    const agents: AgentSummary[] = [
      { slug: 'a1', name: 'Agent One', current: true, sessions: [] },
      { slug: 'a2', name: 'Agent Two', current: false, sessions: [] },
    ]
    const { client } = makeClient({ [Cmd.AgentList]: { ok: true, payload: { agents } } })
    render(client)
    await act(async () => {
      buttonByLabel('Agents and sessions').click()
    })
    expect(store.state.agentPickerOpen).toBe(true)
    expect(store.state.agentList).toEqual(agents)
  })

  it('Agents and sessions button does not open the picker on a failed response', async () => {
    const { client } = makeClient({ [Cmd.AgentList]: { ok: false, payload: null } })
    render(client)
    await act(async () => {
      buttonByLabel('Agents and sessions').click()
    })
    expect(store.state.agentPickerOpen).toBe(false)
  })

  it('renaming the agent input commits agent.rename on blur', async () => {
    const { client, calls } = makeClient()
    render(client)
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Agent name"]')!
    input.value = 'Renamed Agent'
    input.focus()
    // happy-dom only routes React's onBlur through a real focus->blur cycle.
    await act(async () => {
      input.blur()
    })
    expect(calls).toContainEqual({ name: Cmd.AgentRename, payload: { name: 'Renamed Agent' } })
    expect(store.state.agentName).toBe('Renamed Agent')
  })

  it('blurring an empty agent name falls back to Untitled Agent', async () => {
    store.set({ agentName: 'Previous Name' })
    const { client, calls } = makeClient()
    render(client)
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Agent name"]')!
    input.value = '   '
    input.focus()
    await act(async () => {
      input.blur()
    })
    expect(calls).toContainEqual({ name: Cmd.AgentRename, payload: { name: 'Untitled Agent' } })
  })

  it('blurring with an unchanged name sends no rename', async () => {
    const { client, calls } = makeClient()
    render(client)
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Agent name"]')!
    input.focus()
    await act(async () => {
      input.blur()
    })
    expect(calls.filter((c) => c.name === Cmd.AgentRename)).toHaveLength(0)
  })

  it('Enter in the agent input commits via blur', async () => {
    const { client, calls } = makeClient()
    render(client)
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Agent name"]')!
    input.value = 'Enter Renamed'
    input.focus()
    // Enter routes through (e.target).blur(), which commits the rename.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(calls).toContainEqual({ name: Cmd.AgentRename, payload: { name: 'Enter Renamed' } })
  })
})
