import { useEffect, useState } from 'react'
import { BackendClient } from '../../backend'
import { useUIState } from '../../store'
import { activeSelection } from './chip-utils'
import { ThinkingMenu } from './picker-menu'
import { useThinkingLevels } from './use-thinking-levels'

const CONTROL_CLASS = 'flex items-center gap-1.5 rounded-md px-2 py-1 transition-colors hover:bg-surface2 disabled:opacity-60'
const LEVEL_TEXT_CLASS = 'whitespace-nowrap font-mono text-xs text-mute'

function ThinkingStatusControl({
  status,
  error,
  thinkingLevel,
  onRetry,
}: {
  status: 'loading' | 'error'
  error: string
  thinkingLevel: string
  onRetry: () => void
}) {
  if (status === 'loading') {
    return (
      <div className="no-drag relative shrink-0">
        <button disabled aria-label="Loading thinking levels" title="Loading thinking levels…" className={CONTROL_CLASS}>
          <span className={LEVEL_TEXT_CLASS}>…</span>
        </button>
      </div>
    )
  }
  return (
    <div className="no-drag relative shrink-0">
      <button
        onClick={onRetry}
        aria-label="Retry thinking levels"
        title={`Thinking levels unavailable: ${error || 'unknown error'} — click to retry`}
        className={CONTROL_CLASS}
      >
        <span className={LEVEL_TEXT_CLASS}>{thinkingLevel || '…'} · retry</span>
      </button>
    </div>
  )
}

/**
 * The small companion control beside the composer's provider/model combobox:
 * the live model's thinking level. Deliberately separate from the combobox —
 * it applies in place (agent.thinking.set: no settings rewrite, no sidecar
 * restart), so it must not ride the configuration.select path. Hidden for a successful
 * empty level list; loading and error states remain visible for recovery.
 */
export function ThinkingControl({ client }: { client: BackendClient }) {
  const authStatus = useUIState((s) => s.auth.status)
  const thinkingLevel = useUIState((s) => s.thinkingLevel)
  const [open, setOpen] = useState(false)
  const { activeId, activeModel, configured } = activeSelection(authStatus)
  const { levels, status, error, retry, setLevel } = useThinkingLevels(client, activeId, activeModel, configured)

  // Escape closes the menu (backdrop click handled inline below).
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  if (!configured || status === 'idle') return null
  if (status !== 'ready') {
    return (
      <ThinkingStatusControl
        status={status}
        error={error}
        thinkingLevel={thinkingLevel}
        onRetry={() => {
          setOpen(false)
          retry()
        }}
      />
    )
  }
  if (levels.length === 0) return null

  return (
    <div className="no-drag relative shrink-0">
      <button
        onClick={() => setOpen((cur) => !cur)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`Thinking: ${thinkingLevel || 'unset'} — click to change`}
        className={CONTROL_CLASS}
      >
        <span className={LEVEL_TEXT_CLASS}>{thinkingLevel || '…'}</span>
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute bottom-full left-0 z-50 mb-1 w-40 rounded-lg border border-line bg-base py-1 shadow-xl">
            <ThinkingMenu
              levels={levels}
              currentLevel={thinkingLevel}
              onPick={(lv) => {
                setOpen(false)
                void setLevel(lv)
              }}
            />
          </div>
        </>
      )}
    </div>
  )
}
