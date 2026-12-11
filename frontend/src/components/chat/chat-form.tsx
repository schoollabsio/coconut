import { useRef, useEffect } from 'react'

/** Input grows with the draft up to this height, then scrolls. */
const MAX_INPUT_HEIGHT = 160

interface ChatFormProps {
  draft: string
  setDraft: React.Dispatch<React.SetStateAction<string>>
  busy: boolean
  onSend: () => Promise<void>
  onCancel: () => void
  /** Open the content modal (the document icon, left of the send button). */
  onOpenContent?: () => void
}

/**
 * The composer: a rounded pill holding the textarea and a single round button —
 * Send while idle, Stop while a run is busy. Enter sends, Shift+Enter inserts a
 * newline. Empty drafts are rejected by the caller's send(); the textarea grows
 * with the draft up to MAX_INPUT_HEIGHT and collapses again when a send clears it.
 */
export function ChatForm({ draft, setDraft, busy, onSend, onCancel, onOpenContent }: ChatFormProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const autoresize = () => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, MAX_INPUT_HEIGHT) + 'px'
  }

  // Runs on every draft change, so clearing the draft on send collapses the box.
  useEffect(() => {
    autoresize()
  }, [draft])

  return (
    <form
      className="mt-3 flex items-center gap-2 rounded-3xl bg-surface2 px-4 py-2"
      onSubmit={(e) => {
        e.preventDefault()
        void onSend()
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
          autoresize()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            void onSend()
          }
        }}
        className="select-text min-w-0 flex-1 resize-none overflow-y-auto bg-transparent py-1 text-base leading-loose text-ink outline-none placeholder-faint"
      />
      {onOpenContent && (
        <button
          type="button"
          onClick={onOpenContent}
          aria-label="Open content"
          title="Open content"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-mute transition-colors hover:bg-surface2 hover:text-ink"
        >
          <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-1.5a1.5 1.5 0 00-.442-1.058l-.845-.845a1.5 1.5 0 01-.441-1.058V4.5a.75.75 0 00-.75-.75h-9a.75.75 0 00-.75.75v9a.75.75 0 00.75.75h9a.75.75 0 00.75-.75" />
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 7.5h.01M12 10.5h.01M12 13.5h.01" />
          </svg>
        </button>
      )}
      {busy ? (
        <button
          type="button"
          onClick={onCancel}
          aria-label="Stop the agent"
          title="Stop the agent"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-raised text-mute transition-colors hover:bg-danger/80 hover:text-onaccent"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
            <rect x="6" y="6" width="12" height="12" rx="1.5" />
          </svg>
        </button>
      ) : (
        <button
          type="submit"
          aria-label="Send message"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent text-onaccent transition-colors hover:bg-accenthover"
        >
          <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 19V5m-7 7l7-7 7 7" />
          </svg>
        </button>
      )}
    </form>
  )
}
