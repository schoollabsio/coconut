/**
 * workspace-containment — classify a propose_edit target against the
 * workspace (issue #151). Pure, so the "never auto-approve an
 * out-of-workspace write" rule is testable without a store or React.
 *
 * The backend canonicalizes the target and sends it as ApprovalRequest.path;
 * the workspace root is in the header snapshot. Containment is therefore
 * decided at sync/render time from those two strings. FAIL CLOSED: anything
 * not provably inside the workspace — no workspace known, a relative or
 * missing path — counts as out-of-workspace, so the auto-approve clock never
 * fires an unclassifiable target.
 */

/** True when `target` (an absolute canonical path) IS `workspace` or sits
 *  strictly inside it. Segment-boundary safe: "/work/ws" contains
 *  "/work/ws/a" but not "/workshop/ws/a" or "/work/ws-other". */
export function isContainedInWorkspace(target: string | undefined, workspace: string | undefined): boolean {
  if (!target || !workspace) return false
  if (workspace === '/' || workspace === '\\') return target.startsWith(workspace)
  const w = workspace.replace(/[\\/]+$/, '')
  if (!w) return false
  if (target === w) return true
  return target.startsWith(w + '/') || target.startsWith(w + '\\')
}

/** May this approval be armed by auto-approve? Only propose_edit approvals
 *  carry a target path; bash approvals keep their existing gating. A
 *  propose_edit approval is armable only when its target is provably inside
 *  the workspace (#151). */
export function mayAutoApprove(
  approval: { kind?: string; path?: string },
  workspace: string | undefined,
): boolean {
  if (approval.kind !== 'propose_edit') return true
  return isContainedInWorkspace(approval.path, workspace)
}