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
 * The header hosts the content-library picker for documents (tool/diff views
 * host a ✕ instead, which closes the modal). Dismiss via the ✕, clicking the
 * backdrop, or Escape.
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

  return (
    <>
      {/* Backdrop: clicking it closes the modal. */}
      <div className="fixed inset-0 z-40 bg-base/70" onClick={close} />
      {/* The modal: a full-height right-edge panel, like the Settings modal. */}
      <div className="fixed no-drag right-0 top-0 bottom-0 z-50 w-full max-w-3xl flex flex-col bg-base border-l border-line shadow-2xl overflow-hidden">
        <ModalHeader view={view} header={header} contentLibrary={contentLibrary} client={client} onClose={close} />
        <ModalBody view={view} hasLibrary={contentLibrary.length > 0} />
      </div>
    </>
  )
}

/** The header line: a picker for documents, a ✕ to close the modal. */
function ModalHeader({
  view,
  header,
  contentLibrary,
  client,
  onClose,
}: {
  view: PanelView
  header: ReturnType<typeof panelHeader>
  contentLibrary: ContentEntry[]
  client: BackendClient
  onClose: () => void
}) {
  const isDocument = view.kind === 'content' || view.kind === 'empty'
  return (
    <div className="flex items-center gap-2 border-b border-line px-3 py-2">
      <span className={`w-2 h-2 rounded-full shrink-0 ${header.dot}`} />
      {isDocument ? (
        <ContentPicker
          current={header.fileLabel}
          title={header.pickerTitle}
          entries={contentLibrary}
          client={client}
        />
      ) : (
        <span className="truncate text-sm text-dim font-mono">{header.fileLabel}</span>
      )}
      <span className={`text-xs uppercase tracking-wider ${header.statusClass}`}>{header.statusText}</span>
      <button type="button" onClick={onClose} className="dismiss-btn" title="Close this view" aria-label="Close this view">
        ✕
      </button>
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
