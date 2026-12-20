/**
 * storeClocks — the wall-clock timers behind auto-approve.
 *
 * autoApprove.ts owns the arithmetic (pure, no timers); UIStore owns the
 * pending set; this module is the seam between them: it schedules one timeout
 * per running deadline and, when one expires, sends the ordinary approval
 * response. It lives outside store.ts so the timing rules and their races sit
 * in one place that can be tested with a fake context and fake timers.
 */
import { armPlan, cancel as spentClock, dueIds, fired as firedClock, markUntimed, type Deadline } from './auto-approve'
import type { ApprovalDecision } from './approval-actions'
import type { Notification, UIState } from './store-state'
import { mayAutoApprove } from './workspace-containment'

/** The slice of the store the clock owner may touch. */
export interface ClockCtx {
  state: UIState
  set(patch: Partial<UIState>): void
  pushNotification(level: Notification['level'], message: string): void
  /** Transport for one decision, injected by the bootstrapper (App.tsx). */
  respondApproval: ((approvalId: string, decision: ApprovalDecision) => Promise<boolean>) | null
}

/** Scheduled clocks by approval id: the handle plus the instant it was armed
 *  for, so an unchanged deadline is never restarted and a moved one never keeps
 *  a stale handle. */
export type ClockTimers = Map<string, { handle: ReturnType<typeof setTimeout>; expiresAt: number }>

/** Re-derive the clocks from the current pending set: a newly pending approval
 *  gets a clock, an existing one keeps whatever it had (running, cancelled or
 *  untimed), a resolved one is dropped. With the mode off there are no clocks.
 *
 *  Out-of-workspace propose_edit targets are NEVER armed (#151): the clock is
 *  reserved for in-workspace reading time, and an out-of-workspace write is a
 *  decision only a human makes with the full canonical path in front of them.
 *  An already-armed out-of-workspace approval is disarmed the moment it is
 *  classified. */
export function syncClocks(ctx: ClockCtx, timers: ClockTimers): void {
  const { on, deadlines } = ctx.state.autoApprove
  const pending = ctx.state.pendingApprovals
  const workspace = ctx.state.workspace?.path
  const armable = pending.filter((approval) => mayAutoApprove(approval, workspace))
  const next = on ? armPlan(armable, deadlines, Date.now()) : {}
  for (const approval of pending) {
    if (mayAutoApprove(approval, workspace)) continue
    const current = next[approval.id] ?? deadlines[approval.id]
    if (current?.mode === 'running') next[approval.id] = spentClock()
  }
  ctx.set({ autoApprove: { on, deadlines: next } })
  schedule(ctx, timers, next)
}

/** The header switch flipping ON — forward-only. Every approval ALREADY waiting
 *  is marked untimed rather than armed: a switch nobody was watching must not
 *  start a countdown under a request that did not have one, so only approvals
 *  that arrive from here on are ever armed. */
export function enableClocks(ctx: ClockCtx, timers: ClockTimers): void {
  const deadlines = markUntimed(ctx.state.pendingApprovals, ctx.state.autoApprove.deadlines)
  ctx.set({ autoApprove: { on: true, deadlines } })
  schedule(ctx, timers, deadlines)
}

/** The header switch flipping OFF: every clock dies immediately, marks
 *  included. Switching back on marks the whole pending set untimed again, so an
 *  approval can never come back armed from an off/on round trip. */
export function disableClocks(ctx: ClockCtx, timers: ClockTimers): void {
  ctx.set({ autoApprove: { on: false, deadlines: {} } })
  schedule(ctx, timers, {})
}

/** Take one clock out of the timer's hands for good — `cancelled` when the user
 *  pressed "cancel timer", `fired` when the budget ran out. Either way the clock
 *  ends up non-running, so `schedule` drops its handle and one deadline yields at
 *  most one decision however the response comes back. */
function settle(ctx: ClockCtx, timers: ClockTimers, approvalId: string, next: Deadline): void {
  const deadlines = { ...ctx.state.autoApprove.deadlines, [approvalId]: next }
  ctx.set({ autoApprove: { ...ctx.state.autoApprove, deadlines } })
  schedule(ctx, timers, deadlines)
}

/** The card's "cancel timer": this decision is the user's to make by hand. */
export function spendClock(ctx: ClockCtx, timers: ClockTimers, approvalId: string): void {
  settle(ctx, timers, approvalId, spentClock())
}

/** A clock expired. Two races to lose quietly: the approval may already be
 *  resolved (a click, another window, the backend), and the switch may have been
 *  flipped off in the meantime. */
export function fireClock(ctx: ClockCtx, timers: ClockTimers, approvalId: string): void {
  // Defence in depth (#151): an out-of-workspace approval never fires, even
  // if a stale running deadline somehow survived classification.
  const approval = ctx.state.pendingApprovals.find((a) => a.id === approvalId)
  if (approval && !mayAutoApprove(approval, ctx.state.workspace?.path)) {
    settle(ctx, timers, approvalId, spentClock())
    return
  }
  // Marked `fired`, NOT `cancelled`: the card must not tell the user they took
  // this countdown back when it simply ran out.
  settle(ctx, timers, approvalId, firedClock())
  if (!ctx.state.autoApprove.on) return
  if (!ctx.state.pendingApprovals.some((a) => a.id === approvalId)) return
  if (!ctx.respondApproval) {
    ctx.pushNotification('error', 'Auto-approve could not send: no backend connection')
    return
  }
  void ctx.respondApproval(approvalId, 'allow').then((ok) => {
    if (!ok) ctx.pushNotification('warning', 'An auto-approval no longer applied (already resolved elsewhere?)')
  })
}

/** Fire anything already overdue. The safety net for a timer that never got its
 *  callback: a hidden or occluded window throttles timers, and a suspended
 *  process sleeps straight through a deadline — without this, the user comes
 *  back to a card still counting down over a decision that was due minutes ago. */
export function sweepDueClocks(ctx: ClockCtx, timers: ClockTimers): void {
  if (!ctx.state.autoApprove.on) return
  for (const id of dueIds(ctx.state.autoApprove.deadlines, Date.now())) fireClock(ctx, timers, id)
}

function schedule(ctx: ClockCtx, timers: ClockTimers, deadlines: Record<string, Deadline>) {
  const now = Date.now()
  for (const [id, timer] of timers) {
    const live = deadlines[id]
    if (live?.mode === 'running' && live.expiresAt === timer.expiresAt) continue
    clearTimeout(timer.handle)
    timers.delete(id)
  }
  for (const [id, deadline] of Object.entries(deadlines)) {
    if (deadline.mode !== 'running' || timers.has(id)) continue
    const handle = setTimeout(() => fireClock(ctx, timers, id), Math.max(0, deadline.expiresAt - now))
    timers.set(id, { handle, expiresAt: deadline.expiresAt })
  }
}
