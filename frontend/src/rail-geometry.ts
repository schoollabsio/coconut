export interface RailMeasure {
  x: number
  top: number
  bottom: number
}

export type RailRow =
  | { kind: 'user'; key: string }
  | { kind: 'text'; key: string }
  | { kind: 'tool'; key: string }
  | { kind: 'group'; key: string; expanded?: boolean }
  | { kind: 'group-tool'; key: string; parentKey: string }
  | { kind: 'thinking-group'; key: string; expanded?: boolean }
  | { kind: 'thinking-para'; key: string; parentKey: string }
  | { kind: 'busy'; key: string }

export type RailPath = { kind: 'line' | 'curve'; d: string }

function verticalPath(from: RailMeasure, to: RailMeasure): RailPath {
  return {
    kind: 'line',
    d: `M ${from.x} ${from.bottom} L ${to.x} ${to.top}`,
  }
}

function elbowPath(from: RailMeasure, to: RailMeasure): RailPath {
  // Two 90° quarter-turns: down, across the lane gap, then down. The corner
  // radius is capped by the lane offset and the vertical gap so the corners stay tight.
  const startY = from.bottom
  const endY = to.top
  const dx = to.x - from.x
  const gap = Math.max(0, endY - startY)
  if (Math.abs(dx) < 2 || gap < 2) return verticalPath(from, to)
  const h = Math.sign(dx)
  const r = Math.max(1, Math.min(12, gap / 2 - 1, (Math.abs(dx) - 2) / 2))
  const midY = (startY + endY) / 2
  const legStartX = from.x + r * h
  const legEndX = to.x - r * h
  return {
    kind: 'curve',
    d: `M ${from.x} ${startY} L ${from.x} ${midY - r} Q ${from.x} ${midY} ${legStartX} ${midY} H ${legEndX} Q ${to.x} ${midY} ${to.x} ${midY + r} L ${to.x} ${endY}`,
  }
}

/** A row on the main line: anything that is neither a user prompt nor a group child. */
type MainRow = Exclude<RailRow, { kind: 'user' } | { kind: 'group-tool' } | { kind: 'thinking-para' }>
type ChildRow = Extract<RailRow, { kind: 'group-tool' } | { kind: 'thinking-para' }>

/** An expanded group whose children are still being walked. `isThinking`
 *  marks a thinking branch: thinking items must stay on the rail even when
 *  part of their group could not be measured this pass. */
type Branch = { headerKey: string; lastChildKey: string | null; isThinking?: boolean }

/**
 * The walk's running state. `lastMainKey` is the previous main-line bullet
 * (the only one a vertical may start from) and `openBranch` the group whose
 * children may still follow — both reset at a user row.
 */
type Walk = {
  lines: RailPath[]
  curves: RailPath[]
  lastMainKey: string | null
  openBranch: Branch | null
  get: (key: string) => RailMeasure | null
}

/**
 * Build the rail overlay paths from the rendered row topology plus measured
 * bullet boxes. User rows split the rail into independent segments.
 */
export function buildRailPaths(rows: RailRow[], positions: Record<string, RailMeasure>): RailPath[] {
  const walk: Walk = {
    lines: [],
    curves: [],
    lastMainKey: null,
    openBranch: null,
    get: (key) => positions[key] ?? null,
  }
  for (const row of rows) {
    // A user row starts a fresh segment: nothing above it may connect across.
    if (row.kind === 'user') {
      walk.lastMainKey = null
      walk.openBranch = null
      continue
    }
    // Unmeasured rows (off-screen, not yet rendered) are skipped, not connected.
    const pos = walk.get(row.key)
    if (!pos) continue
    if (row.kind === 'group-tool' || row.kind === 'thinking-para') connectChild(walk, row, pos)
    else connectMain(walk, row, pos)
  }
  // Curves after lines: they cross the lanes, so they paint on top.
  return [...walk.lines, ...walk.curves]
}

/** The last drawn position in a branch, falling back to a thinking header. */
function branchOrigin(walk: Walk, branch: Branch): RailMeasure | null {
  if (!branch.lastChildKey) return walk.get(branch.headerKey)
  return walk.get(branch.lastChildKey)
    ?? (branch.isThinking ? walk.get(branch.headerKey) : null)
}

/** The branch a main row opens for its own children: an expanded tool or
 *  thinking group. Anything else leaves no branch open. */
function openOwnBranch(row: MainRow): Branch | null {
  // Thinking is a group like tool calls: it stays expanded while it is the newest
  // thinking entry (auto-collapse) or pinned open explicitly.
  return (row.kind === 'group' || row.kind === 'thinking-group') && row.expanded
    ? { headerKey: row.key, lastChildKey: null, isThinking: row.kind === 'thinking-group' }
    : null
}

/** Connect a main-line row, first closing an open group branch if one is open. */
function connectMain(walk: Walk, row: MainRow, pos: RailMeasure): void {
  const branch = walk.openBranch
  // A thinking header still owns the section when all of its paragraph rows
  // were unmeasured, so that branch has to be closed here too.
  if (branch && (branch.lastChildKey || branch.isThinking)) {
    // With a measured child the spine elbows back from the last drawn child (a
    // thinking branch falls back to its header). With no measured child at all
    // there is no child-lane anchor to elbow from, and a straight main-lane
    // line from the header — or from the previous main row — would run straight
    // through the thinking section. Break the spine here instead; it resumes at
    // this row, and once the paragraph markers are measured the walk reconnects
    // header -> paragraphs -> this row with the usual elbows.
    if (branch.lastChildKey) {
      const from = branchOrigin(walk, branch)
      if (from) walk.curves.push(elbowPath(from, pos))
    }
    walk.openBranch = null
    walk.lastMainKey = row.key
    // Closing the old branch must not swallow this row's own expansion: an
    // expanded group here still opens its branch for its children.
    walk.openBranch = openOwnBranch(row)
    return
  }
  if (walk.lastMainKey) {
    const prevPos = walk.get(walk.lastMainKey)
    if (prevPos) walk.lines.push(verticalPath(prevPos, pos))
  }
  walk.lastMainKey = row.key
  walk.openBranch = openOwnBranch(row)
}

function connectThinkingChild(walk: Walk, row: Extract<ChildRow, { kind: 'thinking-para' }>, pos: RailMeasure): void {
  // A measured header that did not open this branch belongs to a collapsed (or
  // otherwise closed) group. Only recover a missing-header measurement here.
  if (walk.get(row.parentKey)) return
  // The header may have been unmeasured, so recover from the last main anchor.
  const anchor = walk.lastMainKey ? walk.get(walk.lastMainKey) : null
  if (anchor) walk.curves.push(elbowPath(anchor, pos))
  walk.openBranch = { headerKey: row.parentKey, lastChildKey: row.key, isThinking: true }
}

function pushChildPath(walk: Walk, branch: Branch, from: RailMeasure, pos: RailMeasure): void {
  if (branch.lastChildKey) walk.lines.push(verticalPath(from, pos))
  else walk.curves.push(elbowPath(from, pos))
}

/** Connect a group child: elbow out from the header, then straight down the children. */
function connectChild(walk: Walk, row: ChildRow, pos: RailMeasure): void {
  const branch = walk.openBranch
  // A thinking paragraph whose group never branched out on this pass still
  // belongs on the rail; tool-group children keep the old foreign-branch rule.
  if (row.kind === 'thinking-para' && branch?.headerKey !== row.parentKey) {
    connectThinkingChild(walk, row, pos)
    return
  }
  if (!branch || branch.headerKey !== row.parentKey) return
  const from = branchOrigin(walk, branch)
  if (from) pushChildPath(walk, branch, from, pos)
  // Advance even when the bullet above was unmeasured, so the next child does
  // not keep retrying the same missing anchor.
  walk.openBranch = { ...branch, lastChildKey: row.key }
}
