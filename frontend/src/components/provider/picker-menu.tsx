import type { ReactNode } from 'react'

export function MenuLabel({ children }: { children: ReactNode }) {
  return <div className="px-3 pt-1.5 pb-1 text-xs font-mono uppercase tracking-wider text-faint">{children}</div>
}

export function MenuRow({ label, sub, checked, onClick }: { label: string; sub?: string; checked?: boolean; onClick: () => void }) {
  return (
    <button onClick={onClick} className="w-full flex items-baseline gap-2 px-3 py-1.5 text-left hover:bg-surface2 transition-colors">
      <span className="w-3 shrink-0 self-center text-xs text-accent">{checked ? '✓' : ''}</span>
      <span className="text-xs text-ink truncate">{label}</span>
      {sub && <span className="text-xs text-faint truncate">{sub}</span>}
    </button>
  )
}

/** The thinking levels the current model supports (composer's thinking control). */
export function ThinkingMenu({
  levels,
  currentLevel,
  onPick,
}: {
  levels: string[]
  currentLevel: string
  onPick: (level: string) => void
}) {
  return (
    <>
      <MenuLabel>thinking</MenuLabel>
      {levels.map((lv) => (
        <MenuRow key={lv} checked={currentLevel === lv} label={lv} onClick={() => onPick(lv)} />
      ))}
    </>
  )
}
