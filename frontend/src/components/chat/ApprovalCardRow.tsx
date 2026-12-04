import { memo, type ReactNode } from 'react'
import type { BackendClient } from '../../backend'
import { Cmd } from '../../protocol'
import { store } from '../../store'
import { ApprovalClock } from '../ApprovalClock'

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

/** what / why / raw command summary. */
function ApprovalSummary({ kind, what, why, command }: {
  kind: 'propose_edit' | 'bash'
  what?: string
  why?: string
  command?: string
}) {
  const showCommand = kind === 'bash' && !!command
  return (
    <>
      {what && <div className="what">{what}</div>}
      {why && <div className="why">{why}</div>}
      {showCommand && <pre className="command">{command}</pre>}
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

/** Steps + countdown + actions + hint row. */
function ApprovalFooter({
  approvalId, what, why, steps, showSteps, onApprove, onDismiss, onViewDiff,
}: {
  approvalId: string
  what?: string
  why?: string
  steps: string[]
  showSteps: boolean
  onApprove: () => void
  onDismiss: () => void
  onViewDiff?: () => void
}) {
  return (
    <>
      {showSteps && <ApprovalSteps steps={steps} />}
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
      <ApprovalSummary kind={kind} what={what} why={why} command={command} />
      <ApprovalFooter
        approvalId={approvalId}
        what={what}
        why={why}
        steps={steps ?? []}
        showSteps={showSteps}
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
