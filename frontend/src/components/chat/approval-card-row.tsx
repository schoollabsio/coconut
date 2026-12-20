import { memo, useState, type ReactNode } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faArrowRight, faChevronRight, faCircleInfo } from '@fortawesome/free-solid-svg-icons'
import { store, useUIState } from '../../store'
import { ApprovalClock, useApprovalClock } from '../approval-clock'
import { collapseHomeDir } from '../../path-display'
import { isContainedInWorkspace } from '../../workspace-containment'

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
        className={`approval group relative flex min-w-0 cursor-pointer items-center gap-3 ${mlClass} ${ringClass}`}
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

const WHY_ROW = 'flex items-center gap-1 truncate ml-1 italic text-xs leading-body text-mute opacity-80 transition-opacity group-hover:opacity-100'
const STEP_ROW = 'flex items-center gap-1 truncate not-italic text-xs leading-body text-mute opacity-80 transition-opacity group-hover:opacity-100'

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
          <span className="w-4 shrink-0 text-center font-mono text-xs leading-none opacity-90">{i + 1}.</span>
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

/** The pinned-diff affordance: an info icon anchored in the card's top-right
 *  corner. Clicking it opens the diff in the content modal (the file picker
 *  stays available there). Stops propagation so it never triggers the card's
 *  own click-to-focus. */
function DiffInfoButton({ onViewDiff }: { onViewDiff: () => void }) {
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onViewDiff() }}
      onKeyDown={(e) => { e.stopPropagation() }}
      title="View diff"
      aria-label="View diff"
      className="absolute right-1.5 top-1.5 z-10 inline-flex h-6 w-6 items-center justify-center rounded-md text-dim transition-colors hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-linestrong"
    >
      <FontAwesomeIcon icon={faCircleInfo} className="h-4 w-4" aria-hidden="true" />
    </button>
  )
}

/** The full target path of a propose_edit approval (#151): the approval card
 *  must never show only a basename — the decision is made on the REAL path,
 *  home-collapsed for legibility (the same convention as the header's
 *  workspace path). An out-of-workspace target is marked: that decision is a
 *  human one, and the auto-approve clock is kept off it. */
function TargetPath({ path }: { path: string }) {
  const workspace = useUIState((s) => s.workspace)
  const homeDir = workspace?.homeDir
  const outside = !isContainedInWorkspace(path, workspace?.path)
  return (
    <div
      className={`mt-0.5 ml-[18px] flex min-w-0 items-center gap-1.5 font-mono text-xs leading-body ${outside ? 'text-warn' : 'text-mute'}`}
      data-testid="approval-target-path"
    >
      <span className="truncate" title={path} data-full-path={path}>
        {collapseHomeDir(path, homeDir ?? '')}
      </span>
      {outside && <span className="shrink-0 uppercase tracking-wide">outside workspace</span>}
    </div>
  )
}

/** propose_edit approvals always carry their target path on the card (#151);
 *  bash approvals have no target and render nothing here. */
function EditTargetPath({ kind, path }: { kind: 'propose_edit' | 'bash'; path?: string }) {
  if (kind !== 'propose_edit' || !path) return null
  return <TargetPath path={path} />
}

/** The approval card: layout shell wrapping the interactive body. */
function ApprovalCardInner({
  railKey, lane, approvalId, kind, what, why, command, steps, path, diff, focused,
}: ApprovalCardRowProps) {
  const { view } = useApprovalClock({ id: approvalId, what, why })
  const showSteps = !!steps && steps.length > 0
  const showDiff = kind === 'propose_edit' && !!diff
  const showCommand = kind === 'bash' && !!command
  const viewDiff = () => {
    if (!diff) return
    store.pinDiff({ title: diffPinTitle(kind, path), path: path ?? '', diff })
    store.setContentModalOpen(true)
  }

  return (
    <ApprovalCardLayout railKey={railKey} lane={lane} focused={focused} onFocus={() => store.focusApproval(approvalId)}>
      {showDiff && <DiffInfoButton onViewDiff={viewDiff} />}
      <div className={`flex min-w-0 flex-1 flex-col ${showDiff ? 'pr-6' : ''}`}>
        <EditTargetPath kind={kind} path={path} />
        <ApprovalSummary what={what} why={why} />
        {showSteps && <ApprovalSteps steps={steps ?? []} />}
        {showCommand && <CommandDisclosure command={command} />}
      </div>
      <ApprovalClock view={view} onCancel={() => store.cancelApprovalClock(approvalId)} />
    </ApprovalCardLayout>
  )
}

const str = (v: string | null | undefined): string => (v == null ? '' : v)
const strArr = (v: string[] | null | undefined): string[] => (v == null ? [] : v)

const areEqual = (prev: ApprovalCardRowProps, next: ApprovalCardRowProps) =>
  [prev.railKey, prev.lane, prev.approvalId, prev.kind, str(prev.what), str(prev.why), str(prev.command), str(prev.path), str(prev.diff), prev.focused, ...strArr(prev.steps)].join('|') ===
  [next.railKey, next.lane, next.approvalId, next.kind, str(next.what), str(next.why), str(next.command), str(next.path), str(next.diff), next.focused, ...strArr(next.steps)].join('|')

export default memo(ApprovalCardInner, areEqual)
