/**
 * pathDisplay — workspace path display helpers.
 *
 * The header shows the workspace path. As the window narrows the path must
 * shrink to stay legible: it truncates the middle (keeping the beginning and
 * end visible) and collapses a leading home-directory prefix to ~. Both are
 * pure functions so the rules stay testable; the caller supplies the path and
 * the home directory (the backend reports the home directory through the
 * snapshot — the frontend cannot know it otherwise).
 */

/** Is this home string a filesystem root (or a root plus nothing else)?
 *  Collapsing a root home to "~" would rewrite every path on the disk
 *  ("/etc/x" → "~/etc/x"), so a root home is left alone. */
function isRootHome(home: string): boolean {
  return home === '/' || home === '\\' || /^[A-Za-z]:$/.test(home)
}

/**
 * Collapse a leading home-directory prefix to "~".
 *  '/home/user/projects/x' with home '/home/user' → '~/projects/x'.
 *  '/home/user' with home '/home/user' → '~'.
 *  A home with a trailing separator still matches. Paths outside the home
 *  directory — and prefixes that stop at a non-separator boundary (a segment
 *  that merely starts with the same text, like "/home/user2") — are returned
 *  unchanged. A root home is never collapsed.
 */
export function collapseHomeDir(path: string, homeDir: string): string {
  if (!path || !homeDir) return path
  const home = homeDir.replace(/[\\/]+$/, '')
  if (!home || isRootHome(home)) return path
  if (path === home) return '~'
  if (path.startsWith(home)) {
    const next = path[home.length]
    if (next === '/' || next === '\\') return `~${path.slice(home.length)}`
  }
  return path
}

/**
 * Middle-truncate a path to at most `maxChars` characters, keeping the
 * beginning and the end visible. A single '…' stands in for the omitted
 * middle. With no room left (maxChars < 3) just the ellipsis is returned.
 */
export function middleTruncatePath(path: string, maxChars: number): string {
  if (path.length <= maxChars) return path
  if (maxChars < 3) return '…'
  const budget = maxChars - 1 // reserve one slot for the ellipsis
  const front = Math.ceil(budget / 2)
  const back = budget - front
  return `${path.slice(0, front)}…${path.slice(path.length - back)}`
}

/**
 * The largest rendering of `path` that fits `maxPx` of measured width.
 * `measure` reports the pixel width of one candidate string (a DOM-side probe
 * in the component, a simple function in tests). Returns the full path when
 * it already fits; otherwise the most-character-clamped rendering whose
 * measured width fits. If no candidate fits, the shortest rendering is
 * returned (CSS clips the rest).
 */
export function fitPathToWidth(path: string, maxPx: number, measure: (s: string) => number): string {
  if (path.length <= 3) return path
  if (measure(path) <= maxPx) return path
  let best = middleTruncatePath(path, 3)
  let lo = 3
  let hi = path.length
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const candidate = middleTruncatePath(path, mid)
    if (measure(candidate) <= maxPx) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}
