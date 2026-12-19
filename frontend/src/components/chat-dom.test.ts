// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendClient } from '../backend'
import type { ChatMessage } from '../protocol'
import { store } from '../store'
import { Chat } from './chat'

const { buildRailPathsSpy } = vi.hoisted(() => ({ buildRailPathsSpy: vi.fn() }))

vi.mock('../rail-geometry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../rail-geometry')>()
  return {
    ...actual,
    buildRailPaths: (...args: Parameters<typeof actual.buildRailPaths>) => {
      buildRailPathsSpy({
        keys: Object.keys(args[1]),
        paragraphText: document.querySelector('[data-rail-key="a1-think-p1"]')?.parentElement?.parentElement?.textContent,
      })
      return actual.buildRailPaths(...args)
    },
  }
})

vi.mock('../backend', () => ({ diagnose: vi.fn(), BackendClient: class {} }))
vi.mock('@wailsio/runtime', () => ({
  Browser: { OpenURL: vi.fn() },
  Events: { On: vi.fn() },
  Call: { ByID: vi.fn() },
}))
vi.mock('../../bindings/github.com/jschool/coconut/index.js', () => ({
  App: { Command: vi.fn(), RequestSnapshot: vi.fn() },
}))
vi.mock('./chat/chat-form', () => ({ ChatForm: () => null }))
vi.mock('./chat/compaction-rail', () => ({ CompactionRail: () => null }))
vi.mock('../markdown', () => ({ Markdown: () => null }))

const assistant = (id: string, seq: number, text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  seq,
  role: 'assistant',
  text,
  ...extra,
})

const geometry: Record<string, { x: number; top: number; bottom: number }> = {
  'a1-think': { x: 10, top: 20, bottom: 30 },
  'a1-think-p0': { x: 30, top: 40, bottom: 50 },
  'a1-think-p1': { x: 30, top: 60, bottom: 70 },
  a2: { x: 10, top: 90, bottom: 100 },
}

const connectedPaths = [
  'M 30 50 L 30 60',
  'M 10 30 L 10 31 Q 10 35 14 35 H 26 Q 30 35 30 39 L 30 40',
  'M 30 70 L 30 71 Q 30 80 21 80 H 19 Q 10 80 10 89 L 10 90',
]

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect
}

describe('Chat rail DOM measurement', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    geometry.a2 = { x: 10, top: 90, bottom: 100 }
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const key = this.dataset.railKey
      const measured = key ? geometry[key] : undefined
      if (!measured) return rect(0, 0, 0, 0)
      return rect(measured.x, measured.top, 0, measured.bottom - measured.top)
    })
    store.setAgent({
      status: 'reasoning',
      toolCalls: [],
      messages: [
        assistant('a1', 1, '', { thinking: 'para one\n\npara two', thinkingDone: false }),
        assistant('a2', 2, 'answer'),
      ],
    })
    store.set({ expandedGroups: new Set(), pendingApprovals: [], compaction: null })
    buildRailPathsSpy.mockClear()
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    store.set({
      agent: { status: 'idle', messages: [], toolCalls: [] },
      expandedGroups: new Set(),
      pendingApprovals: [],
      compaction: null,
    })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function renderChat() {
    // Stub client: the composer's provider/model combobox issues auth.status /
    // auth.models commands on mount — resolve them as failed so the control
    // falls back to its neutral state without network chatter.
    const client = {
      command: vi.fn(() => Promise.resolve({ ok: false, error: { code: 'x', message: 'stub' } })),
      onMessage: vi.fn(() => () => {}),
    } as unknown as BackendClient
    await act(async () => {
      root.render(createElement(Chat, { client }))
    })
  }

  function paths() {
    return [...container.querySelectorAll('svg path')].map((path) => path.getAttribute('d'))
  }

  it('measures committed paragraph markers before and after deferred tail text', async () => {
    await renderChat()

    // FadingTail appends its text in a passive effect, after Chat's layout
    // measurement. The marker itself is already present on every pass.
    expect(buildRailPathsSpy).toHaveBeenCalled()
    const firstMeasurement = buildRailPathsSpy.mock.calls[0][0]
    expect(firstMeasurement.keys).toEqual(expect.arrayContaining(['a1-think', 'a1-think-p0', 'a1-think-p1', 'a2']))
    expect(firstMeasurement.keys).toHaveLength(4)
    expect(firstMeasurement.paragraphText).not.toContain('para two')
    expect(buildRailPathsSpy.mock.calls.at(-1)?.[0].paragraphText).toContain('para two')
    for (const [measurement] of buildRailPathsSpy.mock.calls) {
      expect(measurement.keys).toEqual(expect.arrayContaining(['a1-think-p0', 'a1-think-p1']))
    }

    expect(container.querySelector('[data-rail-key="a1-think-p0"]')).not.toBeNull()
    expect(container.querySelector('[data-rail-key="a1-think-p1"]')).not.toBeNull()
    expect(container.querySelector('[data-rail-key="a1-think-p1"]')?.parentElement?.parentElement?.textContent).toContain('para two')
    expect(paths()).toEqual(connectedPaths)
  })

  it('closes and reopens a thinking branch when DOM markers are absent from a measurement pass', async () => {
    await renderChat()
    const markerKeys = ['a1-think-p0', 'a1-think-p1']
    const markers = markerKeys.map((key) => container.querySelector(`[data-rail-key="${key}"]`))

    // Simulate the walk-level unmeasured state at the DOM boundary. This is an
    // injected measurement condition, not a claim that the app removes attrs.
    // Every row keeps its real lane (main x=10, child x=30): with the paragraph
    // markers missing, the spine must break across the thinking section rather
    // than draw a straight main-lane line from the label to the next statement.
    markers.forEach((marker) => marker?.removeAttribute('data-rail-key'))
    await act(async () => {
      store.set({ expandedGroups: new Set() })
    })
    expect(paths()).toEqual([])

    markerKeys.forEach((key, index) => markers[index]?.setAttribute('data-rail-key', key))
    await act(async () => {
      store.set({ expandedGroups: new Set() })
    })
    expect(paths()).toEqual(connectedPaths)
  })

  it('connects a paragraph row committed between measurement passes', async () => {
    store.setAgent({
      messages: [
        assistant('a1', 1, '', { thinking: 'para one', thinkingDone: false }),
        assistant('a2', 2, 'answer'),
      ],
    })
    await renderChat()
    expect(container.querySelector('[data-rail-key="a1-think-p1"]')).toBeNull()
    expect(buildRailPathsSpy.mock.calls[0][0].keys).not.toContain('a1-think-p1')

    await act(async () => {
      store.set({
        agent: {
          ...store.state.agent,
          messages: [
            assistant('a1', 1, '', { thinking: 'para one\n\npara two', thinkingDone: false }),
            assistant('a2', 2, 'answer'),
          ],
        },
      })
    })

    expect(container.querySelector('[data-rail-key="a1-think-p1"]')).not.toBeNull()
    expect(buildRailPathsSpy.mock.calls.at(-1)?.[0].keys).toContain('a1-think-p1')
    expect(paths()).toEqual(connectedPaths)
  })
})
