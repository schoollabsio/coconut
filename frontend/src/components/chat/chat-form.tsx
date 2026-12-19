import { useRef, useLayoutEffect } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faFileLines, faStop, faArrowUp, faCheck } from '@fortawesome/free-solid-svg-icons'

/** Input grows with the draft up to this height, then scrolls. */
const MAX_INPUT_HEIGHT = 160

interface ChatFormProps {
  draft: string
  setDraft: React.Dispatch<React.SetStateAction<string>>
  busy: boolean
  /** True while any approval is still pending. */
  hasPending: boolean
  /** Approve the first pending approval (yellow button). */
  onApprove: () => void
  onSend: () => Promise<void>
  onCancel: () => void
  /** Open the content modal (the document icon, left of the send button). */
  onOpenContent?: () => void
}

/**
 * The composer: a rounded pill holding the textarea and the right-side action
 * button(s). With a pending approval, the action button is a yellow check that
 * approves the first pending call — it never sends the draft. If the user has
 * typed a message, a red send button appears to its right, sending the text and
 * dismissing the pending approvals (so a plain send can't silently dismiss a
 * tool call you meant to approve). Enter activates the check while the draft is
 * empty, otherwise it sends. Empty drafts are rejected by the caller's send().
 */
export function ChatForm({ draft, setDraft, busy, hasPending, onApprove, onSend, onCancel, onOpenContent }: ChatFormProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const hasText = draft.trim().length > 0

  const submit = () => {
    if (hasPending && !hasText) {
      onApprove()
      return
    }
    void onSend()
  }

  const autoresize = () => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, MAX_INPUT_HEIGHT) + 'px'
  }

  // Runs on every draft change, so clearing the draft on send collapses the box.
  // Layout effect, so the composer has its new height before the parent's
  // tail-follow pin reads the scroller geometry.
  useLayoutEffect(() => {
    autoresize()
  }, [draft])

  return (
    <form
      className="no-drag mt-3 flex shrink-0 items-center gap-2 rounded-xl bg-surface2 px-4 py-2"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <textarea
        ref={inputRef}
        rows={1}
        value={draft}
        placeholder="Ask a follow-up…"
        aria-label="Message the agent"
        onChange={(e) => {
          setDraft(e.target.value)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            submit()
          }
        }}
        className="select-text min-w-0 flex-1 resize-none overflow-y-auto bg-transparent py-1 [font-size:var(--text-base)] leading-body text-ink outline-none placeholder-faint"
      />
      {onOpenContent && (
        <button
          type="button"
          onClick={onOpenContent}
          aria-label="Open content"
          title="Open content"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-dim transition-colors hover:bg-surface2 hover:text-ink"
        >
          <FontAwesomeIcon icon={faFileLines} className="h-5 w-5" />
        </button>
      )}
      {hasPending ? (
        <>
          <button
            type="button"
            onClick={onApprove}
            aria-label="Approve pending tool call"
            title="Approve pending tool call"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-warn text-onaccent transition-colors hover:bg-warn/90"
          >
            <FontAwesomeIcon icon={faCheck} className="h-5 w-5" />
          </button>
          {hasText && (
            <button
              type="submit"
              aria-label="Send and dismiss pending tool calls"
              title="Send and dismiss pending tool calls"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-danger text-onaccent transition-colors hover:bg-danger/90"
            >
              <FontAwesomeIcon icon={faArrowUp} className="h-5 w-5" />
            </button>
          )}
        </>
      ) : busy ? (
        <button
          type="button"
          onClick={onCancel}
          aria-label="Stop the agent"
          title="Stop the agent"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-raised text-mute transition-colors hover:bg-danger/80 hover:text-onaccent"
        >
          <FontAwesomeIcon icon={faStop} className="h-4 w-4" />
        </button>
      ) : (
        <button
          type="submit"
          aria-label="Send message"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent text-onaccent transition-colors hover:bg-accenthover"
        >
          <FontAwesomeIcon icon={faArrowUp} className="h-5 w-5" />
        </button>
      )}
    </form>
  )
}
