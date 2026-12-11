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
 * The content modal: a centered overlay that renders whatever the old content
 * sidebar showed — a document preview, a focused tool call, or a pinned diff —
 * using the same precedence as `resolvePanelView`.
 *
 * It is opened from the document icon in the header or from a "View content"
 * button surfaced when the agent runs a `show_content` call. The top bar mirrors
 * the old panel header: a picker for documents, a ✕ for tool/diff views.
 */
export function ContentModal({ client, open, onClose }: { client: BackendClient; open: boolean; onClose: () => void }) {
  const content = useUIState((s) => s.content)
  const contentLibrary = useUIState((s) => s.contentLibrary)
  const toolCalls = useUIState((s) => s.agent.toolCalls)
  const focusedToolCallId = useUIState((s) => s.focusedToolCallId)
  const contentPinned = useUIState((s) => s.contentPinned)
  const diffPin = useUIState((s) => s.diffPin)

  if (!open) return null

  const view = resolvePanelView({ focusedToolCallId, diffPin, contentPinned, content, toolCalls })
  const header = panelHeader(view, content?.path ?? null)

  const closeView = () => {
    store.clearDiffPin()
    if (view.kind === 'tool') store.unfocusToolCall()
    onClose()
  }

  return (
    <>
      <div className="fixed inset-0 z-50" onClick={closeView} aria-hidden />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Content"
        className="relative z-10 flex max-w-3xl w-full max-h-[85vh] mt-20 flex-col overflow-hidden rounded-xl border border-line bg-base shadow-2xl"
      >
        <ModalHeaderRow view={view} header={header} contentLibrary={contentLibrary} client={client} onClose={closeView} />
        <ModalBody view={view} hasLibrary={contentLibrary.length > 0} />
      </div>
    </>
  )
}

/** The modal's top line: a dot, the file/library label, and a ✕ to dismiss. */
function ModalHeaderRow({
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
        <ContentPicker current={header.fileLabel} title={header.pickerTitle} entries={contentLibrary} client={client} />
      ) : (
        <span className="truncate text-sm text-dim font-mono">{header.fileLabel}</span>
      )}
      <button type="button" onClick={onClose} className="dismiss-btn ml-auto" title="Close this view" aria-label="Close this view">
        ✕
      </button>
      <span className={`text-xs uppercase tracking-wider ${header.statusClass} ml-auto`}>{header.statusText}</span>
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
