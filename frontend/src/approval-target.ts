/**
 * approval-target — workspace containment for approval targets (issue #151).
 *
 * The backend sends the CANONICAL target path on `ApprovalRequest.path`
 * (absolute, symlinks resolved, `..` collapsed — see canonicalWorkspacePath
 * in internal/core/normalize.go), and the store knows the workspace directory
 * it opened (`state.workspace.path`). This pure classifier decides whether an
 * approval's write target lies inside that workspace, so the auto-approve
 * clock can refuse to arm for anything that would write outside it: an
 * out-of-workspace proposal is always the user's to decide by hand, with the
 * full canonical path visible on the card.
 *
 * String containment only — deliberately, because the frontend has no
 * filesystem. It is only as strong as the canonicalization upstream: the
 * backend canonicalizes before the path reaches the wire, so no `..` or
 * symlink spelling survives to be fooled here.
 */

/** An approval's target-relevant slice (ApprovalRequest satisfies it). */
export interface ApprovalTarget {
  kind?: string
  path?: string
}

function trimTrailingSep(s: string): string {
  return s.length > 1 && (s.endsWith('/') || s.endsWith('\\')) ? s.slice(0, -1) : s
}

/** Absolute on POSIX or Windows (drive letter or UNC)? The backend canonicalizes
 *  every propose_edit target to an absolute path before it reaches the wire;
 *  anything else is unclassifiable here and left alone. */
function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(p)
}

/**
 * True when this approval would write OUTSIDE the workspace: a propose_edit
 * whose canonical target is neither the workspace itself nor inside it.
 *
 * Only `propose_edit` approvals carry a file target; other kinds (bash) have
 * nothing to contain here and are never classified out-of-workspace. Without
 * a workspace (no snapshot yet), without a target path, or with a non-absolute
 * target (the wire always carries the canonical absolute path — anything else
 * is unclassifiable) there is nothing to classify against, so the answer is
 * false — the conservative default for the classification itself is unchanged
 * behaviour, and out-of-workspace targets are additionally surfaced in full on
 * the card regardless.
 */
export function isOutOfWorkspaceTarget(approval: ApprovalTarget, workspacePath?: string): boolean {
  if (approval.kind !== 'propose_edit') return false
  const target = approval.path
  const workspace = workspacePath
  if (!target || !workspace || !isAbsolutePath(target)) return false
  const base = trimTrailingSep(workspace)
  return !(target === base || target.startsWith(base + '/') || target.startsWith(base + '\\'))
}
