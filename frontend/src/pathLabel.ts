/**
 * Path-label helpers for the chat header (#9). The header shows the workspace
 * path next to the auto-approve button; at narrow widths the path must stay
 * legible — a leading home directory collapses to `~`, and the rendered text
 * middle-truncates (keeping the beginning and end visible) once it no longer
 * fits the space it is allotted.
 */

const SEP_CHARS = /[\\/]+$/

/**
 * Collapse a leading home directory to `~` (e.g. `/Users/me/proj` with home
 * `/Users/me` becomes `~/proj`). Returns the path unchanged when the home
 * directory is unknown or the path is not underneath it.
 */
export function collapseHome(path: string, homeDir: string | null | undefined): string {
  if (!path || !homeDir) return path
  const home = homeDir.replace(SEP_CHARS, '')
  if (home === '') {
    // Home is the filesystem root ('/'): collapse any absolute path under it.
    if (path === '/') return '~'
    if (path.startsWith('/')) return '~/' + path.slice(1)
    return path
  }
  if (path === home) return '~'
  for (const sep of ['/', '\\']) {
    if (path.startsWith(home + sep)) {
      // Preserve the path's own separator style and collapse any doubled separators.
      const rest = path.slice(home.length).replace(/^[\\/]+/, sep)
      return '~' + rest
    }
  }
  return path
}

/**
 * Middle-truncate a string to at most `maxLength` characters, keeping the
 * beginning and the end visible with an ellipsis between them. The result is
 * a single line; the ellipsis is the only mark added.
 */
export function truncateMiddle(text: string, maxLength: number): string {
  if (maxLength < 1) return ''
  if (text.length <= maxLength) return text
  if (maxLength <= 3) return text.slice(0, maxLength)
  // Reserve one character for the ellipsis. The tail (the deepest segment)
  // is usually the most identifying part of a path, so it gets more room.
  const budget = maxLength - 1
  const head = Math.max(1, Math.ceil(budget * 0.4))
  const tail = Math.max(1, budget - head)
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`
}
