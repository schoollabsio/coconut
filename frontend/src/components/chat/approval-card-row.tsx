import { memo, useState, type ReactNode } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faArrowRight, faChevronRight } from '@fortawesome/free-solid-svg-icons'
import { store } from '../../store'
import { ApprovalClock, useApprovalClock } from '../approval-clock'

type ApprovalCardRowProps = {
  railKey: string
  lane: 'main' | 'child'
  approvalId: string
  kind: 'propose_edit' | 'bash'
  what?: string
  why?: string
  command?: string
  steps?: string[]
  path?: string
  diff?: string
  focused: boolean
}

/** Title for a pinned diff, mirroring the "Edit <file>" convention. */
function diffPinTitle(kind: 'propose_edit' | 'bash', path?: string) {
  if (!path || kind !== 'propose_edit') return 'Diff'
  const base = path.split('/').pop()
  return base ? `Edit ${base}` : 'Diff'
}

/** Outer grid + rail + the focusable card shell. The shell is a flex row:
 *  content column on the left, the auto-approve badge on the right, vertically
 *  centered against the whole card. */
function ApprovalCardLayout({
  railKey, lane, focused, onFocus, children,
}: {
  railKey: string
  lane: 'main' | 'child'
  focused: boolean
  onFocus: () => void
  children: ReactNode
}) {
  const gridClass = lane === 'child' ? 'grid grid-cols-[30px_1fr] pb-[8px] leading-body' : 'grid grid-cols-[20px_1fr] gap-x-1.5 pb-[8px] leading-body'
  const mlClass = lane === 'child' ? 'ml-1.5' : ''
  const ringClass = focused ? 'ring-1 ring-[rgba(217,160,91,.22)]' : ''
  return (
    <div className={gridClass}>
      <ApprovalRail railKey={railKey} lane={lane} />
      <div
        role="button"
        tabIndex={0}
        onClick={onFocus}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onFocus()
          }
        }}
        className={`approval group flex min-w-0 cursor-pointer items-center gap-3 ${mlClass} ${ringClass}`}
      >
        {children}
      </div>
    </div>
  )
}

/** The rail column: a child indent spacer plus the pending marker dot. */
function ApprovalRail({ railKey, lane }: { railKey: string; lane: 'main' | 'child' }) {
  return (
    <div className="flex items-start">
      {lane === 'child' && <div className="w-[10px] shrink-0" />}
      <div className="rail flex w-[20px] shrink-0 justify-center overflow-visible pt-[16px]">
        <span data-rail-key={railKey} className="rail-marker-dot relative z-10 h-[10px] w-[10px] rounded-full border-2 border-warn bg-warn animate-pulse" />
      </div>
    </div>
  )
}

const WHY_ROW = 'flex items-center gap-1 truncate ml-1 italic text-xs leading-[1.4] text-mute opacity-80 transition-opacity group-hover:opacity-100'
const STEP_ROW = 'flex items-center gap-1 truncate not-italic text-xs leading-[1.4] text-mute opacity-80 transition-opacity group-hover:opacity-100'

/** what / why summary — white what, arrow-led italic why that dims until hover. */
function ApprovalSummary({ what, why }: { what?: string; why?: string }) {
  return (
    <>
      {what && <div className="what">{what}</div>}
      {why && (
        <div className={WHY_ROW}>
          <FontAwesomeIcon icon={faArrowRight} className="inline-block shrink-0" style={{ width: 10, height: 10 }} aria-hidden="true" />
          <span className="truncate">{why}</span>
        </div>
      )}
    </>
  )
}

/** Numbered steps mirroring the tool-row typography. */
function ApprovalSteps({ steps }: { steps: string[] }) {
  return (
    <div className="mt-0.5 flex flex-col gap-0.5 ml-[18px]">
      {steps.map((step, i) => (
        <div key={i} className={STEP_ROW}>
          <span className="w-3 shrink-0 text-center font-mono text-[10px] leading-none opacity-90">{i + 1}.</span>
          <span className="truncate">{step}</span>
        </div>
      ))}
    </div>
  )
}

/** The raw bash command, collapsed by default behind a disclosure toggle. */
function CommandDisclosure({ command }: { command?: string }) {
  const [open, setOpen] = useState(false)
  if (!command) return null
  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o) }}
        aria-expanded={open}
        aria-label={open ? 'Hide command' : 'Show command'}
        title={open ? 'Hide command' : 'Show command'}
        className="flex items-center gap-1.5 text-xs text-dim cursor-pointer"
      >
        <FontAwesomeIcon icon={faChevronRight} className={`w-3 h-3 transition-transform ${open ? 'rotate-90' : ''}`} />
        {open ? 'Hide command' : 'Show command'}
      </button>
      {open && <pre className="command">{command}</pre>}
    </div>
  )
}

/** The footer row: cancel-timer (while running) left, pinned-diff link right. */
function ApprovalFooter({ running, approvalId, showDiff, onViewDiff }: {
  running: boolean
  approvalId: string
  showDiff: boolean
  onViewDiff?: () => void
}) {
  if (!running && !onViewDiff) return null
  return (
    <div className="mt-2 flex items-center justify-between gap-3">
      {running ? (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); store.cancelApprovalClock(approvalId) }}
          title="Stop the countdown — you will approve or dismiss this one yourself"
          className="text-xs text-dim underline decoration-linestrong underline-offset-2 hover:text-mute transition-colors"
        >
          cancel timer
        </button>
      ) : <span />}
      {showDiff && onViewDiff && (
        <button type="button" onClick={(e) => { e.stopPropagation(); onViewDiff() }} className="diff-link">
          view diff ⤢
        </button>
      )}
    </div>
  )
}

/** The approval card: layout shell wrapping the interactive body. */
function ApprovalCardInner({
  railKey, lane, approvalId, kind, what, why, command, steps, path, diff, focused,
}: ApprovalCardRowProps) {
  const { running, view } = useApprovalClock({ id: approvalId, what, why })
  const showSteps = !!steps && steps.length > 0
  const showDiff = kind === 'propose_edit' && !!diff
  const showCommand = kind === 'bash' && !!command
  const viewDiff = () => {
    if (!diff) return
    store.pinDiff({ title: diffPinTitle(kind, path), path: path ?? '', diff })
  }

  return (
    <ApprovalCardLayout railKey={railKey} lane={lane} focused={focused} onFocus={() => store.focusApproval(approvalId)}>
      <div className="flex min-w-0 flex-1 flex-col">
        <ApprovalSummary what={what} why={why} />
        {showSteps && <ApprovalSteps steps={steps ?? []} />}
        {showCommand && <CommandDisclosure command={command} />}
        <ApprovalFooter running={running} approvalId={approvalId} showDiff={showDiff} onViewDiff={showDiff ? viewDiff : undefined} />
      </div>
      <ApprovalClock view={view} />
    </ApprovalCardLayout>
  )
}

const str = (v: string | null | undefined): string => (v == null ? '' : v)
const strArr = (v: string[] | null | undefined): string[] => (v == null ? [] : v)

const areEqual = (prev: ApprovalCardRowProps, next: ApprovalCardRowProps) =>
  [prev.railKey, prev.lane, prev.approvalId, prev.kind, str(prev.what), str(prev.why), str(prev.command), str(prev.path), str(prev.diff), prev.focused, ...strArr(prev.steps)].join('|') ===
  [next.railKey, next.lane, next.approvalId, next.kind, str(next.what), str(next.why), str(next.command), str(next.path), str(next.diff), next.focused, ...strArr(next.steps)].join('|')

export default memo(ApprovalCardInner, areEqual)
