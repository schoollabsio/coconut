import { useEffect } from 'react'
import { BackendClient } from '../backend'
import { store, useUIState } from '../store'
import type { PanelView } from '../panel-view'
import { resolvePanelView } from '../panel-view'
import { Markdown } from './markdown'
import { ContentPicker } from './content/content-picker'
import { EmptyPanel } from './content/empty-panel'
import { DiffView } from './content/diff-view'
import { HtmlPreview } from './content/html-preview'
import { ToolCallView } from './content/tool-call-view'
import { panelHeader } from './content/panel-header'
import type { ContentEntry } from '../protocol'

/**
 * The content modal: a blocking, right-edge panel that replaces the old right
 * sidebar (issue #44). It renders the same three view kinds the sidebar did —
 * a focused tool call, a user-pinned diff, and a `show_content` / library
 * document — but now floats over the chat instead of sitting beside it.
 *
 * Precedence (see resolvePanelView) is unchanged:
 *   1. an explicitly focused tool call
 *   2. a user-pinned diff view
 *   3. user-pinned content (picked from the library dropdown)
 *   4. the latest content
 *   5. empty
 *
 * The header always hosts the content-library picker — even while a tool call
 * or a pinned diff is displayed — so a file can be picked mid-review. A tool call view also
 * hosts a dismiss button (←) that returns to the previously viewed content
 * without closing the modal; the ✕ closes the modal itself. Dismiss via the
 * ✕, clicking the backdrop, or Escape.
 */
export function ContentModal({ client }: { client: BackendClient }) {
  const open = useUIState((s) => s.contentModalOpen)
  const content = useUIState((s) => s.content)
  const contentLibrary = useUIState((s) => s.contentLibrary)
  const toolCalls = useUIState((s) => s.agent.toolCalls)
  const focusedToolCallId = useUIState((s) => s.focusedToolCallId)
  const contentPinned = useUIState((s) => s.contentPinned)
  const diffPin = useUIState((s) => s.diffPin)

  // Escape closes the modal.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') store.setContentModalOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  if (!open) return null

  const view = resolvePanelView({ focusedToolCallId, diffPin, contentPinned, content, toolCalls })
  const header = panelHeader(view, content?.path ?? null)
  const close = () => store.setContentModalOpen(false)
  const dismissToolCall = () => store.focusToolCall(null)

  return (
    <>
      {/* Backdrop: clicking it closes the modal. */}
      <div className="fixed inset-0 z-40 bg-base/70" onClick={close} />
      {/* The modal: a full-height right-edge panel, like the Settings modal. */}
      <div className="fixed no-drag right-0 top-0 bottom-0 z-50 w-full max-w-3xl flex flex-col bg-base border-l border-line shadow-2xl overflow-hidden">
        <ModalHeader view={view} header={header} contentLibrary={contentLibrary} client={client} onClose={close} onDismissToolCall={dismissToolCall} contentPath={content?.path ?? null} />
        <ModalBody view={view} hasLibrary={contentLibrary.length > 0} />
      </div>
    </>
  )
}

/** The header line: the content-library picker (always available), plus a
 * dismiss button for the tool call view and a ✕ to close the modal. */
function ModalHeader({
  view,
  header,
  contentLibrary,
  client,
  onClose,
  onDismissToolCall,
  contentPath,
}: {
  view: PanelView
  header: ReturnType<typeof panelHeader>
  contentLibrary: ContentEntry[]
  client: BackendClient
  onClose: () => void
  onDismissToolCall: () => void
  contentPath: string | null
}) {
  const isTool = view.kind === 'tool'
  // The picker stays available in every view — documents, the empty view,
  // tool calls (a transient overlay on the content docs) and pinned diffs
  // (picking an entry unpins the diff and shows that document). In a tool or
  // diff view the picker reflects the content library — what you return to —
  // not the overlay itself; the overlay's own path is shown alongside.
  const pickerCurrent = view.kind === 'content' || view.kind === 'empty' ? header.fileLabel : (contentPath ?? 'content.md')
  return (
    <div className="flex items-center gap-2 border-b border-line px-3 py-2">
      <span className={`w-2 h-2 rounded-full shrink-0 ${header.dot}`} />
      <ContentPicker
        current={pickerCurrent}
        title={header.pickerTitle ?? 'Content library'}
        entries={contentLibrary}
        client={client}
      />
      {view.kind === 'diff' && (
        <span className="truncate text-xs text-faint font-mono" title={view.pin.path || view.pin.title}>
          {view.pin.path || view.pin.title}
        </span>
      )}
      <span className={`text-xs uppercase tracking-wider ${header.statusClass}`}>{header.statusText}</span>
      <div className="ml-auto flex items-center gap-2">
        {isTool && (
          <button
            type="button"
            onClick={onDismissToolCall}
            className="dismiss-btn"
            style={{ marginLeft: 0 }}
            title="Dismiss this tool call view and back to content"
            aria-label="Dismiss this tool call view"
          >
            ←
          </button>
        )}
        <button type="button" onClick={onClose} className="dismiss-btn" style={{ marginLeft: 0 }} title="Close this view" aria-label="Close this view">
          ✕
        </button>
      </div>
    </div>
  )
}

/** The modal's scrollable content, chosen by view kind. */
function ModalBody({ view, hasLibrary }: { view: PanelView; hasLibrary: boolean }) {
  if (view.kind === 'tool') return <ToolCallView call={view.call} />
  if (view.kind === 'diff') {
    return (
      <div className="flex-1 overflow-y-auto p-4 select-text">
        <div className="max-w-3xl mx-auto">
          <DiffView diff={view.pin.diff} />
        </div>
      </div>
    )
  }
  if (view.kind === 'content') {
    return view.doc.format === 'html'
      ? <HtmlPreview html={view.doc.content} path={view.doc.path} />
      : (
          <div className="flex-1 overflow-y-auto p-4 select-text">
            <div className="max-w-3xl mx-auto">
              <Markdown text={view.doc.content} className="text-ink" />
            </div>
          </div>
        )
  }
  return <EmptyPanel hasLibrary={hasLibrary} />
}
