/**
 * URL validation for clickable Markdown links (issue #53).
 *
 * Hyperlinks rendered in Markdown open in the user's default browser, so they
 * must only ever resolve to an http/https target. Anything else — an unsafe
 * scheme (javascript:, data:, file:, tel:, mailto:), a relative/empty path, or
 * a missing href — is rejected so a link can never trigger unsafe navigation.
 */

/**
 * True when `href` is an `http://` or `https://` URL (the scheme is
 * case-insensitive). Every other value — unsafe schemes, relative or empty
 * paths, and `null`/`undefined` — returns `false`.
 *
 * Uses the URL parser so the scheme check is authoritative rather than a
 * hand-rolled prefix match: `new URL('javascript:alert(1)').protocol` is
 * `'javascript:'`, which this rejects. Malformed or relative inputs throw and
 * are treated as untrusted.
 */
export function isTrustedHttpUrl(href: string | null | undefined): boolean {
  if (!href) return false
  try {
    const url = new URL(href.trim())
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    // Not an absolute URL (relative path, malformed input, …).
    return false
  }
}
