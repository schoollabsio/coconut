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
 * Right panel: the fenced content area. Precedence (see resolvePanelView):
 *  - tool:     a focused tool call renders tool detail (what/why/steps/command)
 *  - diff:     a user-pinned diff view (the "view diff ⤢" link) renders the
 *              full diff — nothing else shows it
 *  - content:  a show_content document (latest, or a pinned library entry)
 *  - empty:    placeholder
 *
 * Approvals are NOT panel views — they live in the chat timeline.
 * The header hosts the content-library picker for documents (tool/diff views
 * host a ✕ instead, which clears the transient view and returns the panel to
 * its baseline).
 */
export function ContentPanel({ client }: { client: BackendClient }) {
  const content = useUIState((s) => s.content)
  const contentLibrary = useUIState((s) => s.contentLibrary)
  const toolCalls = useUIState((s) => s.agent.toolCalls)
  const focusedToolCallId = useUIState((s) => s.focusedToolCallId)
  const contentPinned = useUIState((s) => s.contentPinned)
  const diffPin = useUIState((s) => s.diffPin)

  const view = resolvePanelView({ focusedToolCallId, diffPin, contentPinned, content, toolCalls })
  const header = panelHeader(view, content?.path ?? null)

  const closeView = () => {
    store.clearDiffPin()
    if (view.kind === 'tool') store.unfocusToolCall()
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-base overflow-hidden">
      <PanelHeaderRow view={view} header={header} contentLibrary={contentLibrary} client={client} onClose={closeView} />
      <PanelBody view={view} hasLibrary={contentLibrary.length > 0} />
    </div>
  )
}

/** The header line: a picker for documents, a ✕ for tool/diff views. */
function PanelHeaderRow({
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
        <span className="truncate text-[11px] text-dim font-mono">{header.fileLabel}</span>
      )}
      {!isDocument && (
        <button type="button" onClick={onClose} className="dismiss-btn ml-auto" title="Close this view" aria-label="Close this view">
          ✕
        </button>
      )}
      <span className={`text-[10px] uppercase tracking-wider ${header.statusClass} ${isDocument ? 'ml-auto' : ''}`}>{header.statusText}</span>
    </div>
  )
}

/** The panel's scrollable content, chosen by view kind. */
function PanelBody({ view, hasLibrary }: { view: PanelView; hasLibrary: boolean }) {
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
