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

/** Connect a main-line row, first closing an open group branch if one is open. */
function connectMain(walk: Walk, row: MainRow, pos: RailMeasure): void {
  if (walk.openBranch?.lastChildKey) {
    // The group's children hang in the child lane, so the spine does not resume
    // from the header — it elbows back from the last child that was drawn.
    // A thinking branch whose last child went unmeasured falls back to its
    // header, so the spine never jumps across the section without bending in.
    const childPos = walk.get(walk.openBranch.lastChildKey)
      ?? (walk.openBranch.isThinking ? walk.get(walk.openBranch.headerKey) : null)
    if (childPos) walk.curves.push(elbowPath(childPos, pos))
    walk.openBranch = null
    walk.lastMainKey = row.key
    return
  }
  if (walk.lastMainKey) {
    const prevPos = walk.get(walk.lastMainKey)
    if (prevPos) walk.lines.push(verticalPath(prevPos, pos))
  }
  walk.lastMainKey = row.key
  // Thinking is a group like tool calls: it stays expanded while it is the newest
  // thinking entry (auto-collapse) or pinned open explicitly.
  walk.openBranch =
    (row.kind === 'group' || row.kind === 'thinking-group') && row.expanded
      ? { headerKey: row.key, lastChildKey: null, isThinking: row.kind === 'thinking-group' }
      : null
}

/** Connect a group child: elbow out from the header, then straight down the children. */
function connectChild(walk: Walk, row: ChildRow, pos: RailMeasure): void {
  const branch = walk.openBranch
  // A thinking paragraph whose group never branched out on this pass (the
  // header was unmeasured or skipped while the trace was open) still belongs
  // on the rail: branch out from the nearest main-line anchor above it and
  // keep the chain from there, rather than dropping the paragraph entirely.
  if (row.kind === 'thinking-para' && (!branch || row.parentKey !== branch.headerKey)) {
    const anchor = walk.lastMainKey ? walk.get(walk.lastMainKey) : null
    if (anchor) walk.curves.push(elbowPath(anchor, pos))
    walk.openBranch = { headerKey: row.parentKey, lastChildKey: row.key, isThinking: true }
    return
  }
  // A child of a collapsed group (or of one the walk already left) gets no rail.
  if (!branch || row.parentKey !== branch.headerKey) return
  // A thinking branch whose last child went unmeasured links from its header
  // instead of stranding this paragraph mid-chain.
  const from = branch.lastChildKey
    ? walk.get(branch.lastChildKey) ?? (branch.isThinking ? walk.get(branch.headerKey) : null)
    : walk.get(branch.headerKey)
  if (from) {
    if (branch.lastChildKey) walk.lines.push(verticalPath(from, pos))
    else walk.curves.push(elbowPath(from, pos))
  }
  // The lane advances either way: if the bullet above never measured, the next
  // child must continue from this one rather than retry it forever.
  walk.openBranch = { ...branch, lastChildKey: row.key }
}
