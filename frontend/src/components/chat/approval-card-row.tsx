import { memo, useState, type ReactNode } from 'react'
import type { BackendClient } from '../../backend'
import { Cmd } from '../../protocol'
import { store } from '../../store'
import { ApprovalClock } from '../approval-clock'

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
  client: BackendClient
}

/** Bold the leading verb-ish word of a step ("Install the …") for scannability. */
function stepWithLead(step: string) {
  const m = step.trim().match(/^(\w[\w-]*)(\s.*)?$/)
  if (!m || !m[2]) return step
  return <><b>{m[1]}</b>{m[2]}</>
}

/** Title for a pinned diff, mirroring the "Edit <file>" convention. */
function diffPinTitle(kind: 'propose_edit' | 'bash', path?: string) {
  if (!path || kind !== 'propose_edit') return 'Diff'
  const base = path.split('/').pop()
  return base ? `Edit ${base}` : 'Diff'
}

/** Outer grid + rail + the focusable card shell. Owns layout and keyboard focus. */
function ApprovalCardLayout({
  railKey, lane, focused, onFocus, children,
}: {
  railKey: string
  lane: 'main' | 'child'
  focused: boolean
  onFocus: () => void
  children: ReactNode
}) {
  const gridClass = lane === 'child' ? 'grid grid-cols-[30px_1fr] pb-[8px] leading-[1.45]' : 'grid grid-cols-[20px_1fr] gap-x-1.5 pb-[8px] leading-[1.45]'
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
        className={`approval min-w-0 cursor-pointer ${mlClass} ${ringClass}`}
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

/** what / why summary. The raw command is a separate disclosure below the steps. */
function ApprovalSummary({ what, why }: { what?: string; why?: string }) {
  return (
    <>
      {what && <div className="what">{what}</div>}
      {why && <div className="why">{why}</div>}
    </>
  )
}

/** The numbered, agent-written step list (pending cards only). */
function ApprovalSteps({ steps }: { steps: string[] }) {
  return (
    <ol className="steps" aria-label="What this will do">
      {steps.map((step, i) => (
        <li key={i}>{stepWithLead(step)}</li>
      ))}
    </ol>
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
        <svg
          className={`w-3 h-3 transition-transform ${open ? 'rotate-90' : ''}`}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
        </svg>
        {open ? 'Hide command' : 'Show command'}
      </button>
      {open && <pre className="command">{command}</pre>}
    </div>
  )
}

/** Approve / Dismiss / view-diff actions. The diff link is only offered for files. */
function ApprovalActions({
  onApprove,
  onDismiss,
  onViewDiff,
}: {
  onApprove: () => void
  onDismiss: () => void
  onViewDiff?: () => void
}) {
  return (
    <div className="actions">
      <button type="button" onClick={(e) => { e.stopPropagation(); onApprove() }} title="Approve (⌘+Return)" className="btn-approve">
        Approve
      </button>
      <button type="button" onClick={(e) => { e.stopPropagation(); onDismiss() }} className="btn-dismiss">
        Dismiss
      </button>
      {onViewDiff && (
        <button type="button" onClick={(e) => { e.stopPropagation(); onViewDiff() }} className="diff-link">
          view diff ⤢
        </button>
      )}
    </div>
  )
}

/** Countdown + actions + hint row. Steps and the command disclosure sit above. */
function ApprovalFooter({
  approvalId, what, why, onApprove, onDismiss, onViewDiff,
}: {
  approvalId: string
  what?: string
  why?: string
  onApprove: () => void
  onDismiss: () => void
  onViewDiff?: () => void
}) {
  return (
    <>
      <ApprovalClock approval={{ id: approvalId, what, why }} className="mt-2 text-[11px]" />
      <ApprovalActions onApprove={onApprove} onDismiss={onDismiss} onViewDiff={onViewDiff} />
      <div className="hint">or just type a reply below — sending a message dismisses this request</div>
    </>
  )
}

/** The interactive card body: header, summary, steps, countdown, actions. */
function ApprovalCardBody({
  approvalId, kind, what, why, command, steps, path, diff, client,
}: {
  approvalId: string
  kind: 'propose_edit' | 'bash'
  what?: string
  why?: string
  command?: string
  steps?: string[]
  path?: string
  diff?: string
  client: BackendClient
}) {
  const showSteps = !!steps && steps.length > 0

  const showDiffLink = kind === 'propose_edit' && !!diff
  const showCommand = kind === 'bash' && !!command

  const respond = (decision: 'allow' | 'dismiss') => {
    store.focusApproval(null)
    void client.command(Cmd.ApprovalRespond, { approvalId, decision })
  }
  const viewDiff = () => {
    if (!diff) return
    store.pinDiff({ title: diffPinTitle(kind, path), path: path ?? '', diff })
  }

  return (
    <>
      <div className="k">Approval needed · {kind}</div>
      <ApprovalSummary what={what} why={why} />
      {showSteps && <ApprovalSteps steps={steps ?? []} />}
      {showCommand && <CommandDisclosure command={command} />}
      <ApprovalFooter
        approvalId={approvalId}
        what={what}
        why={why}
        onApprove={() => respond('allow')}
        onDismiss={() => respond('dismiss')}
        onViewDiff={showDiffLink ? viewDiff : undefined}
      />
    </>
  )
}

/** The approval card: layout shell wrapping the interactive body. */
function ApprovalCardInner({
  railKey, lane, approvalId, kind, what, why, command, steps, path, diff, focused, client,
}: ApprovalCardRowProps) {
  return (
    <ApprovalCardLayout railKey={railKey} lane={lane} focused={focused} onFocus={() => store.focusApproval(approvalId)}>
      <ApprovalCardBody approvalId={approvalId} kind={kind} what={what} why={why} command={command} steps={steps} path={path} diff={diff} client={client} />
    </ApprovalCardLayout>
  )
}

const str = (v: string | null | undefined): string => (v == null ? '' : v)
const strArr = (v: string[] | null | undefined): string[] => (v == null ? [] : v)

const areEqual = (prev: ApprovalCardRowProps, next: ApprovalCardRowProps) =>
  [prev.railKey, prev.lane, prev.approvalId, prev.kind, str(prev.what), str(prev.why), str(prev.command), str(prev.path), str(prev.diff), prev.focused, ...strArr(prev.steps)].join('|') ===
  [next.railKey, next.lane, next.approvalId, next.kind, str(next.what), str(next.why), str(next.command), str(next.path), str(next.diff), next.focused, ...strArr(next.steps)].join('|') &&
  prev.client === next.client

export default memo(ApprovalCardInner, areEqual)
