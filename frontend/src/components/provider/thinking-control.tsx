import { useEffect, useState } from 'react'
import { BackendClient } from '../../backend'
import { useUIState } from '../../store'
import { activeSelection } from './chip-utils'
import { ThinkingMenu } from './picker-menu'
import { useThinkingLevels } from './use-thinking-levels'

/**
 * The small companion control beside the composer's provider/model combobox:
 * the live model's thinking level. Deliberately separate from the combobox —
 * it applies in place (agent.thinking.set: no settings rewrite, no sidecar
 * restart), so it must not ride the settings.save path. Hidden when the
 * current model has no levels.
 */
export function ThinkingControl({ client }: { client: BackendClient }) {
  const status = useUIState((s) => s.auth.status)
  const thinkingLevel = useUIState((s) => s.thinkingLevel)
  const [open, setOpen] = useState(false)
  const { activeId, activeModel, configured } = activeSelection(status)
  const { levels, setLevel } = useThinkingLevels(client, activeId, activeModel, configured)

  // Escape closes the menu (backdrop click handled inline below).
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  if (levels.length === 0) return null

  return (
    <div className="no-drag relative shrink-0">
      <button
        onClick={() => setOpen((cur) => !cur)}
        disabled={!configured}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`Thinking: ${thinkingLevel || 'unset'} — click to change`}
        className="flex items-center gap-1.5 rounded-md px-2 py-1 transition-colors hover:bg-surface2 disabled:opacity-60"
      >
        <span className="whitespace-nowrap font-mono text-xs text-mute">{thinkingLevel || '…'}</span>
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
